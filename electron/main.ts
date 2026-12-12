import fs from "node:fs";
import {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  Menu,
  nativeTheme,
  type MessagePortMain,
  type MenuItemConstructorOptions,
  type IpcMainInvokeEvent,
} from "electron";
import { store } from "./store";

import { fileURLToPath } from "node:url";
import path from "node:path";
import { exec, execSync, spawn, type ChildProcess } from "node:child_process";
import os from "node:os";

import { WebSocket } from "ws";
import Database from "better-sqlite3";
import { UISqliteDB } from "./ui-sqlite-db";
import { GraphSnapshotManager } from "./graph-snapshot-manager";
import {
  GRAPH_SNAPSHOT_META_INDEX,
  GRAPH_SNAPSHOT_SCHEMA_VERSION,
  GRAPH_SNAPSHOT_STATUS,
} from "../src/graph-snapshot/constants";

import { getSerializedViewRegistry, getRegisteredNodeTypes } from "./view-generator";
import type { GenerateViewRequest } from "../src/views/types";
import type {
  GraphSnapshotPortRequest,
  LargeDataKind,
  LargeDataRequestArgs,
  SharedLargeDataHandle,
} from "../src/graph-snapshot/types";

const BACKEND_PORT = 3030;
let backendProcess: ChildProcess | null = null;
let backendWs: WebSocket | null = null;
let backendRestartCount = 0;
const MAX_BACKEND_RESTARTS = 3;
let backendRestartTimeout: NodeJS.Timeout | null = null;
const projectSqlitePaths = new Map<string, string>();
const gitCommitSnapshotPaths = new Map<string, string>();
const pendingProjectOpens = new Map<string, Promise<{ sqlitePath: string }>>();
const inlineLargeDataHandles = new Map<
  string,
  {
    kind: LargeDataKind;
    key: string;
    version: number;
    dataBuffer: ArrayBufferLike;
    metaBuffer: ArrayBufferLike;
    details?: Record<string, GraphNodeDetail>;
  }
>();
const MAX_INLINE_HANDLES = 20;

function touchInlineHandle(handleId: string) {
  const entry = inlineLargeDataHandles.get(handleId);
  if (entry) {
    inlineLargeDataHandles.delete(handleId);
    inlineLargeDataHandles.set(handleId, entry);
  }
}

async function isBackendAlive(): Promise<boolean> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${BACKEND_PORT}`);
    const timeout = setTimeout(() => {
      ws.terminate();
      resolve(false);
    }, 500);

    ws.on("open", () => {
      clearTimeout(timeout);
      ws.terminate();
      resolve(true);
    });

    ws.on("error", () => {
      clearTimeout(timeout);
      ws.terminate();
      resolve(false);
    });
  });
}

async function startBackend() {
  if (backendProcess) return;

  if (backendRestartTimeout) {
    clearTimeout(backendRestartTimeout);
    backendRestartTimeout = null;
  }

  // Try to connect to an existing backend first
  if (await isBackendAlive()) {
    console.log(
      `Using existing backend already running on port ${BACKEND_PORT}`,
    );
    backendRestartCount = 0;
    connectToBackend();
    return;
  }

  // Resolve binary path
  let serverPath = process.env.REACT_MAP_SERVER_PATH;
  let useCli = false;
  let spawnExe = "node";

  if (!serverPath) {
    // 1. Check if 'nexiq' is available in the system PATH (global install)
    try {
      const isWindows = process.platform === "win32";
      const checkCmd = isWindows ? "where nexiq" : "which nexiq";
      const globalPath = execSync(checkCmd, {
        encoding: "utf8",
        shell: isWindows ? "cmd.exe" : "/bin/sh",
        env: {
          ...process.env,
          PATH:
            process.env.PATH +
            (isWindows ? ";" : ":") +
            "/usr/local/bin:/opt/homebrew/bin",
        },
      }).trim();
      if (globalPath && fs.existsSync(globalPath)) {
        serverPath = globalPath;
        useCli = true;
        // If it's a binary/shim, we might not need 'node' to run it
        spawnExe = serverPath;
        console.log(`Found nexiq in PATH: ${serverPath}`);
      }
    } catch {
      // not in PATH
    }
  }

  if (!serverPath) {
    // 1b. Check common pnpm global path on macOS/Linux
    const home = os.homedir();
    const pnpmPath = path.join(home, "Library/pnpm/nexiq");
    if (fs.existsSync(pnpmPath)) {
      serverPath = pnpmPath;
      useCli = true;
      spawnExe = serverPath;
      console.log(`Found nexiq in pnpm global path: ${serverPath}`);
    }
  }

  if (!serverPath) {
    // 2. Check for bundled CLI in app resources (for packaged builds)
    const bundledPath = path.join(
      process.resourcesPath || "",
      "bin",
      process.platform === "win32" ? "nexiq.exe" : "nexiq",
    );
    if (fs.existsSync(bundledPath)) {
      serverPath = bundledPath;
      useCli = true;
      spawnExe = serverPath;
      console.log(`Found bundled nexiq: ${serverPath}`);
    }
  }

  if (!serverPath) {
    // 3. Try to find the CLI in the monorepo (development)
    const cliPath = path.join(
      process.env.APP_ROOT!,
      "..",
      "nexiq",
      "packages",
      "cli",
      "dist",
      "cli.js",
    );

    if (fs.existsSync(cliPath)) {
      serverPath = cliPath;
      useCli = true;
      spawnExe = "node";
    }
  }

  if (!serverPath) {
    // 4. Fallback to direct server dist (legacy development)
    const directPath = path.join(
      process.env.APP_ROOT!,
      "..",
      "nexiq",
      "packages",
      "server",
      "dist",
      "index.js",
    );
    if (fs.existsSync(directPath)) {
      serverPath = directPath;
      useCli = false;
      spawnExe = "node";
    }
  }

  if (!serverPath) {
    console.warn(
      "Backend server/cli not found. Please ensure nexiq is installed or built.",
    );
    return;
  }

  console.log(
    `Starting backend from: ${serverPath} (useCli: ${useCli}, exe: ${spawnExe})`,
  );

  const spawnArgs = useCli
    ? spawnExe === "node"
      ? [serverPath, "start", "--foreground", "--port", BACKEND_PORT.toString()]
      : ["start", "--foreground", "--port", BACKEND_PORT.toString()]
    : [serverPath];

  backendProcess = spawn(spawnExe, spawnArgs, {
    stdio: ["inherit", "inherit", "inherit", "ipc"],
    env: {
      ...process.env,
      PORT: BACKEND_PORT.toString(),
      NODE_ENV: VITE_DEV_SERVER_URL ? "development" : "production",
    },
  });

  backendProcess.on("error", (err) => {
    console.error("Failed to start backend process:", err);
  });

  backendProcess.on("exit", (code, signal) => {
    console.log(
      `Backend process exited with code ${code} and signal ${signal}`,
    );
    backendProcess = null;

    if (!isQuitting && code !== 0 && signal === null) {
      if (backendRestartCount < MAX_BACKEND_RESTARTS) {
        backendRestartCount++;
        console.warn(
          `Backend crashed. Restarting (${backendRestartCount}/${MAX_BACKEND_RESTARTS}) in 1s...`,
        );
        backendRestartTimeout = setTimeout(() => {
          startBackend();
        }, 1000);
      } else {
        console.error(
          `Backend failed to start after ${MAX_BACKEND_RESTARTS} retries.`,
        );
      }
    }
  });

  // Wait a bit for the server to start
  await new Promise((resolve) => setTimeout(resolve, 2000));
  connectToBackend();
}

function connectToBackend() {
  if (backendWs) return;

  backendWs = new WebSocket(`ws://127.0.0.1:${BACKEND_PORT}`);

  backendWs.on("open", () => {
    console.log("Connected to shared backend");
    backendRestartCount = 0; // Reset restart count on successful connection
  });

  backendWs.on("message", (data) => {
    try {
      const parsed = JSON.parse(data.toString());
      handleBackendMessage(parsed);
      // Handle messages from backend (e.g., project_opened, graph_data)
      // This will need to be integrated with the window management logic
    } catch (e: unknown) {
      console.error("Error handling backend message", e);
    }
  });

  backendWs.on("error", (err) => {
    console.warn("Backend connection error, retrying in 5s...", err.message);
    backendWs = null;
    for (const [, request] of pendingRequests) {
      clearTimeout(request.timeout);
      request.reject(new Error("Backend connection error"));
    }
    pendingRequests.clear();
    setTimeout(connectToBackend, 5000);
  });

  backendWs.on("close", () => {
    console.log("Backend connection closed");
    backendWs = null;
    for (const [, request] of pendingRequests) {
      clearTimeout(request.timeout);
      request.reject(new Error("Backend connection closed"));
    }
    pendingRequests.clear();
  });
}

const pendingRequests = new Map<
  string,
  {
    resolve: (value: unknown) => void;
    reject: (reason?: unknown) => void;
    timeout: NodeJS.Timeout;
    chunksMap: Map<string, string[]>;
  }
>();

interface BackendResponsePayload {
  chunk?: string;
  index?: number;
  total?: number;
  message?: string;
  [key: string]: unknown;
}

interface BackendMessage {
  type: string;
  payload: BackendResponsePayload;
  requestId: string;
}

function handleBackendMessage(data: BackendMessage) {
  try {
    const {
      type: responseType,
      payload: responsePayload,
      requestId: responseId,
    } = data;

    const pending = pendingRequests.get(responseId);
    if (!pending) return;

    if (responseType === "chunked_response") {
      const { chunk, index, total } = responsePayload;
      if (
        typeof chunk !== "string" ||
        typeof index !== "number" ||
        typeof total !== "number"
      ) {
        return;
      }

      let chunks = pending.chunksMap.get(responseId);
      if (!chunks) {
        chunks = new Array(total);
        pending.chunksMap.set(responseId, chunks);
      }
      chunks[index] = chunk;

      // Check if all chunks received
      const receivedCount = chunks.filter((c) => c !== undefined).length;
      if (receivedCount === total) {
        clearTimeout(pending.timeout);
        const fullData = chunks.join("");
        pending.chunksMap.delete(responseId);
        pendingRequests.delete(responseId);
        try {
          pending.resolve(JSON.parse(fullData));
        } catch (e) {
          pending.reject(new Error(`Failed to parse reassembled JSON: ${e}`));
        }
      }
      return;
    }

    if (responseType === "deepen_progress") {
      // Intermediate progress for an in-flight deepen_all request: forward
      // to the renderer without resolving the pending request.
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) {
          window.webContents.send("deepen-progress", responsePayload);
        }
      }
      return;
    }

    clearTimeout(pending.timeout);
    pendingRequests.delete(responseId);

    if (responseType === "error") {
      pending.reject(
        new Error(responsePayload.message || "Unknown backend error"),
      );
    } else {
      pending.resolve(responsePayload);
    }
  } catch (e) {
    console.error("Error in handleBackendMessage", e);
  }
}

async function requestBackend<K extends BackendMessageType>(
  type: K,
  payload: BackendRequestMap[K]["payload"],
  timeoutMs: number = 30000,
): Promise<BackendRequestMap[K]["response"]> {
  // If not connected, wait up to 10 seconds for it to connect
  if (!backendWs || backendWs.readyState !== WebSocket.OPEN) {
    console.log(
      `Backend not connected yet, waiting for connection... (currently ${backendWs ? backendWs.readyState : "null"})`,
    );
    const startWait = Date.now();
    while (
      (!backendWs || backendWs.readyState !== WebSocket.OPEN) &&
      Date.now() - startWait < 10000
    ) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  if (!backendWs || backendWs.readyState !== WebSocket.OPEN) {
    throw new Error(
      `Backend not connected (state: ${backendWs ? backendWs.readyState : "null"})`,
    );
  }

  return new Promise<BackendRequestMap[K]["response"]>((resolve, reject) => {
    const requestId = Math.random().toString(36).substring(7);

    const timeout = setTimeout(() => {
      pendingRequests.delete(requestId);
      reject(new Error(`Timeout waiting for backend response: ${type}`));
    }, timeoutMs);

    pendingRequests.set(requestId, {
      resolve: (value: unknown) =>
        resolve(value as BackendRequestMap[K]["response"]),
      reject,
      timeout,
      chunksMap: new Map(),
    });

    backendWs!.send(JSON.stringify({ type, payload, requestId }));
  });
}

import type { AppStateData, GlobalSettings } from "./types";
import { ANALYSIS_SCHEMA_VERSION } from "@nexiq/shared";
import type {
  DatabaseData,
  GitStatus,
  GitCommit,
  GitFileDiff,
  NexiqConfig,
  BackendRequestMap,
  BackendMessageType,
} from "@nexiq/shared";
import { type UIStateMap } from "../src/graph/types";
import type { GraphNodeDetail } from "@nexiq/extension-sdk";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// The built directory structure
//
// ├─┬─┬ dist
// │ │ └── index.html
// │ │
// │ ├─┬ dist-electron
// │ │ ├── main.js
// │ │ └── preload.mjs
// │
process.env.APP_ROOT = path.join(__dirname, "..");

// 🚧 Use ['ENV_NAME'] avoid vite:define plugin - Vite@2.x
export const VITE_DEV_SERVER_URL = process.env["VITE_DEV_SERVER_URL"];
export const MAIN_DIST = path.join(process.env.APP_ROOT, "dist-electron");
export const RENDERER_DIST = path.join(process.env.APP_ROOT, "dist");

process.env.VITE_PUBLIC = VITE_DEV_SERVER_URL
  ? path.join(process.env.APP_ROOT, "public")
  : RENDERER_DIST;

const windowProjects = new Map<number, string | null>();
let isQuitting = false;
const graphSnapshotManager = new GraphSnapshotManager(
  () => BrowserWindow.getAllWindows(),
  resolveLargeDataSnapshotPath,
);

function getInlineHandleId(kind: LargeDataKind, key: string) {
  return `${kind}:${key}`;
}

function buildHandleFromEntry(entry: {
  kind: LargeDataKind;
  key: string;
  version: number;
  dataBuffer: ArrayBufferLike;
  metaBuffer: ArrayBufferLike;
}): SharedLargeDataHandle {
  return {
    kind: entry.kind,
    key: entry.key,
    version: entry.version,
    dataBuffer: entry.dataBuffer,
    metaBuffer: entry.metaBuffer,
  };
}

function broadcastLargeDataUpdate(payload: {
  kind: LargeDataKind;
  key: string;
  snapshotVersion: number;
  byteLength: number;
  status: number;
  handleChanged?: boolean;
  error?: string;
}) {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      window.webContents.send("large-data-updated", payload);
      if (payload.kind === "graph") {
        window.webContents.send("graph-snapshot-updated", payload);
      }
    }
  }
}

function broadcastGraphPipelineProfile(payload: {
  id: string;
  logicalKey: string;
  key: string;
  projectRoot: string;
  view?: string;
  byteLength?: number;
  handleVersion?: number;
  status?: "in_progress" | "completed" | "superseded" | "failed";
  stages: {
    id: string;
    name: string;
    startMs: number;
    endMs: number;
    parentId?: string;
    detail?: string;
  }[];
}) {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      window.webContents.send("graph-pipeline-profile", payload);
    }
  }
}

function offsetProfileStages(
  stages: {
    id: string;
    name: string;
    startMs: number;
    endMs: number;
    parentId?: string;
    detail?: string;
  }[],
  offsetMs: number,
  defaultParentId?: string,
) {
  return stages.map((stage) => ({
    ...stage,
    startMs: stage.startMs + offsetMs,
    endMs: stage.endMs + offsetMs,
    parentId: stage.parentId ?? defaultParentId,
  }));
}

function storeInlineLargeData(
  kind: LargeDataKind,
  key: string,
  encoded: Uint8Array,
  details?: Record<string, GraphNodeDetail>,
) {
  const handleId = getInlineHandleId(kind, key);
  const previous = inlineLargeDataHandles.get(handleId);
  const version = (previous?.version ?? 0) + 1;
  const dataBuffer = new ArrayBuffer(encoded.byteLength);
  new Uint8Array(dataBuffer).set(encoded);
  const metaBuffer = new ArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 4);
  const meta = new Int32Array(metaBuffer);
  meta[GRAPH_SNAPSHOT_META_INDEX.schemaVersion] = GRAPH_SNAPSHOT_SCHEMA_VERSION;
  meta[GRAPH_SNAPSHOT_META_INDEX.snapshotVersion] = version;
  meta[GRAPH_SNAPSHOT_META_INDEX.byteLength] = encoded.byteLength;
  meta[GRAPH_SNAPSHOT_META_INDEX.status] = GRAPH_SNAPSHOT_STATUS.READY;

  const entry = {
    kind,
    key,
    version,
    dataBuffer,
    metaBuffer,
    details,
  };
  inlineLargeDataHandles.set(handleId, entry);
  if (inlineLargeDataHandles.size > MAX_INLINE_HANDLES) {
    const oldestKey = inlineLargeDataHandles.keys().next().value;
    if (oldestKey !== undefined) {
      inlineLargeDataHandles.delete(oldestKey);
    }
  }
  broadcastLargeDataUpdate({
    kind,
    key,
    snapshotVersion: version,
    byteLength: encoded.byteLength,
    status: GRAPH_SNAPSHOT_STATUS.READY,
    handleChanged: true,
  });
  return buildHandleFromEntry(entry);
}

function applyTheme(theme: "dark" | "light") {
  nativeTheme.themeSource = theme;
  const backgroundColor = theme === "dark" ? "#1e1e1e" : "#ffffff";

  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      window.setBackgroundColor(backgroundColor);
    }
  }
}

function getDiffAnalysisKey(
  projectRoot: string,
  selectedCommit: string | null | undefined,
  subProject?: string,
) {
  return `${projectRoot}::${selectedCommit ?? "current"}::${subProject || ""}`;
}

function getViewResultKey(args: GenerateViewRequest) {
  return JSON.stringify({
    projectRoot: args.projectRoot,
    analysisPath: args.analysisPath ?? null,
    analysisPaths: args.analysisPaths ? [...args.analysisPaths].sort() : null,
    selectedCommit: args.selectedCommit ?? null,
    gitComparisonEnabled: args.gitComparisonEnabled ?? false,
    subProject: args.subProject ?? args.subPath ?? null,
    subPath: args.subProject ?? args.subPath ?? null,
    view: args.view,
    lazy: args.lazy ?? false,
    expandedIds: args.expandedIds ? [...args.expandedIds].sort() : null,
    analysisSchemaVersion: ANALYSIS_SCHEMA_VERSION,
  });
}

async function openInlineLargeData(
  args: LargeDataRequestArgs & { kind: LargeDataKind },
) {
  if (args.kind === "diff-analysis") {
    const timings: {
      id: string;
      name: string;
      startMs: number;
      endMs: number;
      parentId?: string;
      detail?: string;
    }[] = [];
    const key = getDiffAnalysisKey(
      args.projectRoot,
      args.selectedCommit,
      args.subProject || args.subPath,
    );
    const cached = inlineLargeDataHandles.get(
      getInlineHandleId(args.kind, key),
    );
    if (cached && !args.refreshHandle) {
      touchInlineHandle(getInlineHandleId(args.kind, key));
      return buildHandleFromEntry(cached);
    }

    const resolveStartedAt = performance.now();
    const { targetPath } = await resolveSqlitePath(
      args.projectRoot,
      args.subProject || args.subPath
        ? path.join(args.projectRoot, (args.subProject || args.subPath)!)
        : undefined,
      args.analysisPaths,
    );

    let commitSqlitePath;
    let parentSqlitePath;
    let headSqlitePath;

    if (args.selectedCommit) {
      const res = await resolveGitCommitSnapshotPath(
        args.projectRoot,
        args.selectedCommit,
        args.subProject || args.subPath,
      );
      commitSqlitePath = res.sqlitePath;
      try {
        const parentRes = await resolveGitCommitSnapshotPath(
          args.projectRoot,
          `${args.selectedCommit}^`,
          args.subProject || args.subPath,
        );
        parentSqlitePath = parentRes.sqlitePath;
      } catch {
        // Parent might not exist
      }
    } else {
      await resolveSqlitePath(
        args.projectRoot,
        args.subProject || args.subPath
          ? path.join(args.projectRoot, (args.subProject || args.subPath)!)
          : undefined,
      );
      const headRes = await resolveGitCommitSnapshotPath(
        args.projectRoot,
        "HEAD",
        args.subProject || args.subPath,
      );
      headSqlitePath = headRes.sqlitePath;
    }

    const { sqlitePath } = await resolveSqlitePath(
      args.projectRoot,
      args.subProject || args.subPath
        ? path.join(args.projectRoot, (args.subProject || args.subPath)!)
        : undefined,
      args.analysisPaths,
    );
    timings.push({
      id: "main:resolve-sqlite-path",
      name: "Resolve sqlite path",
      startMs: 0,
      endMs: performance.now() - resolveStartedAt,
      detail: sqlitePath,
    });

    const diffRequestStartedAt = performance.now();
    const diffPayload = await graphSnapshotManager.requestInlineResult(
      args.kind,
      targetPath,
      sqlitePath,
      {
        type: "diff-analysis",
        kind: args.kind,
        projectRoot: args.projectRoot,
        selectedCommit: args.selectedCommit,
        subProject: args.subProject || args.subPath,
        subPath: args.subProject || args.subPath,
        sqlitePath,
        commitSqlitePath,
        parentSqlitePath,
        headSqlitePath,
      },
    );
    const encoded = diffPayload.encoded;
    const requestEndMs =
      timings[0]!.endMs + (performance.now() - diffRequestStartedAt);
    timings.push({
      id: "main:request-inline-result",
      name: "Request inline result",
      startMs: timings[0]!.endMs,
      endMs: requestEndMs,
      detail: `${encoded.byteLength} bytes`,
    });
    timings.push(
      ...offsetProfileStages(
        diffPayload.stages || [],
        timings[0]!.endMs,
        "main:request-inline-result",
      ),
    );

    const storeStartedAt = performance.now();
    const handle = storeInlineLargeData(args.kind, key, encoded);
    const storeDurationMs = performance.now() - storeStartedAt;
    timings.push({
      id: "main:store-inline-buffer",
      name: "Store inline buffer",
      startMs: requestEndMs,
      endMs: requestEndMs + storeDurationMs,
      detail: `${encoded.byteLength} bytes`,
    });
    broadcastGraphPipelineProfile({
      id: args.profilerRunId || `${key}:${handle.version}`,
      logicalKey: args.profilerLogicalKey || key,
      key,
      projectRoot: args.projectRoot,
      byteLength: encoded.byteLength,
      handleVersion: handle.version,
      status: "completed",
      stages: timings,
    });
    return handle;
  }

  if (args.kind === "view-result") {
    if (!args.view) {
      throw new Error("view is required for view-result handles");
    }

    const request: GenerateViewRequest = {
      view: args.view,
      projectRoot: args.projectRoot,
      analysisPath: args.analysisPath,
      analysisPaths: args.analysisPaths,
      selectedCommit: args.selectedCommit,
      subProject: args.subProject || args.subPath,
      subPath: args.subProject || args.subPath,
      refreshHandle: args.refreshHandle,
      gitComparisonEnabled: args.gitComparisonEnabled,
      lazy: args.lazy,
      expandedIds: args.expandedIds,
    };
    const key = getViewResultKey(request);
    const cached = inlineLargeDataHandles.get(
      getInlineHandleId(args.kind, key),
    );
    if (cached && !args.refreshHandle) {
      touchInlineHandle(getInlineHandleId(args.kind, key));
      return buildHandleFromEntry(cached);
    }

    const timings: {
      id: string;
      name: string;
      startMs: number;
      endMs: number;
      parentId?: string;
      detail?: string;
    }[] = [];

    const resolveStartedAt = performance.now();
    let compareSqlitePath: string | undefined;
    let sqlitePath: string;

    if (args.selectedCommit) {
      const commitSnapshot = await resolveGitCommitSnapshotPath(
        args.projectRoot,
        args.selectedCommit,
        args.subProject || args.subPath,
      );
      sqlitePath = commitSnapshot.sqlitePath;

      if (args.gitComparisonEnabled) {
        try {
          const parentSnapshot = await resolveGitCommitSnapshotPath(
            args.projectRoot,
            `${args.selectedCommit}^`,
            args.subProject || args.subPath,
          );
          compareSqlitePath = parentSnapshot.sqlitePath;
        } catch {
          compareSqlitePath = undefined;
        }
      }
    } else {
      const resolved = await resolveSqlitePath(
        args.projectRoot,
        args.analysisPath,
        args.analysisPaths,
      );
      sqlitePath = resolved.sqlitePath;

      if (args.gitComparisonEnabled) {
        const headSnapshot = await resolveGitCommitSnapshotPath(
          args.projectRoot,
          "HEAD",
          args.subProject || args.subPath,
        );
        compareSqlitePath = headSnapshot.sqlitePath;
      }
    }
    timings.push({
      id: "main:resolve-sqlite-path",
      name: "Resolve sqlite path",
      startMs: 0,
      endMs: performance.now() - resolveStartedAt,
      detail: sqlitePath,
    });

    const requestStartedAt = performance.now();
    const payload = await graphSnapshotManager.requestInlineResult(
      args.kind,
      key,
      sqlitePath,
      {
        type: "generate-view",
        kind: args.kind,
        projectRoot: args.projectRoot,
        analysisPath: args.analysisPath,
        analysisPaths: args.analysisPaths,
        selectedCommit: args.selectedCommit,
        subProject: args.subProject || args.subPath,
        subPath: args.subProject || args.subPath,
        view: args.view,
        sqlitePath,
        compareSqlitePath,
        gitComparisonEnabled: args.gitComparisonEnabled,
        lazy: args.lazy,
        expandedIds: args.expandedIds,
      },
    );
    const encoded = payload.encoded;
    const requestEndMs =
      timings[0]!.endMs + (performance.now() - requestStartedAt);
    timings.push({
      id: "main:request-inline-result",
      name: "Request inline result",
      startMs: timings[0]!.endMs,
      endMs: requestEndMs,
      detail: `${encoded.byteLength} bytes`,
    });
    timings.push(
      ...offsetProfileStages(
        payload.stages || [],
        timings[0]!.endMs,
        "main:request-inline-result",
      ),
    );

    const storeStartedAt = performance.now();
    const handle = storeInlineLargeData(
      args.kind,
      key,
      encoded,
      payload.details,
    );
    const storeDurationMs = performance.now() - storeStartedAt;
    timings.push({
      id: "main:store-inline-buffer",
      name: "Store inline buffer",
      startMs: requestEndMs,
      endMs: requestEndMs + storeDurationMs,
      detail: `${encoded.byteLength} bytes`,
    });
    broadcastGraphPipelineProfile({
      id: args.profilerRunId || `${key}:${handle.version}`,
      logicalKey: args.profilerLogicalKey || key,
      key,
      projectRoot: args.projectRoot,
      view: args.view,
      byteLength: encoded.byteLength,
      handleVersion: handle.version,
      status: "completed",
      stages: timings,
    });
    return handle;
  }

  throw new Error(`Unsupported inline large data kind: ${args.kind}`);
}

function createWindow(projectPath?: string, forceEmpty: boolean = false) {
  if (projectPath) {
    for (const [id, path] of windowProjects.entries()) {
      if (path === projectPath) {
        const existingWindow = BrowserWindow.fromId(id);
        if (existingWindow) {
          existingWindow.focus();
          return existingWindow;
        }
      }
    }
  }

  const window = new BrowserWindow({
    icon: path.join(process.env.VITE_PUBLIC!, "electron-vite.svg"),
    webPreferences: {
      preload: path.join(__dirname, "preload.mjs"),
    },
    backgroundColor:
      store.getGlobalConfig().theme === "dark" ? "#09090b" : "#ffffff",
  });

  window.maximize();

  windowProjects.set(window.id, projectPath || null);
  store.setOpenProjects(
    Array.from(windowProjects.values()).map((p) => p || ""),
  );

  window.on("closed", () => {
    if (!isQuitting) {
      windowProjects.delete(window.id);
      store.setOpenProjects(
        Array.from(windowProjects.values()).map((p) => p || ""),
      );
    }
  });

  if (VITE_DEV_SERVER_URL) {
    window.webContents.openDevTools();
  }

  // Test active push message to Renderer-process.
  window.webContents.on("did-finish-load", () => {
    window.webContents.send(
      "main-process-message",
      new Date().toLocaleString(),
    );
  });

  window.webContents.on("before-input-event", (event, input) => {
    const key = input.key.toLowerCase();
    const ctrlOrCmd = input.control || input.meta;
    const shift = input.shift;

    // Ctrl + Shift + R → reload the whole app
    if (ctrlOrCmd && shift && key === "r") {
      event.preventDefault();
      console.log("Reloading the whole app");
      window.webContents.reload();
      return;
    }

    // Ctrl + R → reload the current project
    if (ctrlOrCmd && !shift && key === "r") {
      event.preventDefault();
      console.log("Reloading current project");
      window.webContents.send("reload-project");
    }

    // Ctrl + Shift + N → new window
    if (ctrlOrCmd && shift && key === "n") {
      event.preventDefault();
      createWindow(undefined, true);
    }
  });

  if (VITE_DEV_SERVER_URL) {
    let url = VITE_DEV_SERVER_URL;
    const params = new URLSearchParams();
    if (projectPath) {
      params.append("projectPath", projectPath);
    } else if (forceEmpty) {
      params.append("empty", "true");
    }
    params.append("theme", store.getGlobalConfig().theme);

    const queryString = params.toString();
    if (queryString) {
      url += `?${queryString}`;
    }
    window.loadURL(url);
  } else {
    const indexPath = path.join(RENDERER_DIST, "index.html");
    const params = new URLSearchParams();
    if (projectPath) {
      params.append("projectPath", projectPath);
    } else if (forceEmpty) {
      params.append("empty", "true");
    }
    params.append("theme", store.getGlobalConfig().theme);

    const queryString = params.toString();
    if (queryString) {
      window.loadURL(`file://${indexPath}#/?${queryString}`);
    } else {
      window.loadFile(indexPath);
    }
  }

  return window;
}

function createMenu() {
  const isMac = process.platform === "darwin";

  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? ([
          {
            label: app.name,
            submenu: [
              { role: "about" },
              { type: "separator" },
              { role: "services" },
              { type: "separator" },
              { role: "hide" },
              { role: "hideOthers" },
              { role: "unhide" },
              { type: "separator" },
              { role: "quit" },
            ] as MenuItemConstructorOptions[],
          },
        ] as MenuItemConstructorOptions[])
      : []),
    {
      label: "File",
      submenu: [
        {
          label: "New Window",
          accelerator: "CmdOrCtrl+Shift+N",
          click: () => {
            createWindow(undefined, true);
          },
        },
        { type: "separator" },
        {
          label: "Open Folder...",
          accelerator: "CmdOrCtrl+O",
          click: async () => {
            const focusedWindow = BrowserWindow.getFocusedWindow();
            const result = await dialog.showOpenDialog(focusedWindow!, {
              properties: ["openDirectory"],
            });
            if (!result.canceled && result.filePaths.length > 0) {
              createWindow(result.filePaths[0]);
            }
          },
        },
        { type: "separator" },
        isMac ? { role: "close" } : { role: "quit" },
      ] as MenuItemConstructorOptions[],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ] as MenuItemConstructorOptions[],
    },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ] as MenuItemConstructorOptions[],
    },
    {
      label: "Window",
      submenu: [
        { role: "minimize" },
        { role: "zoom" },
        ...(isMac
          ? ([
              { type: "separator" },
              { role: "front" },
              { type: "separator" },
              { role: "window" },
            ] as MenuItemConstructorOptions[])
          : ([{ role: "close" }] as MenuItemConstructorOptions[])),
      ] as MenuItemConstructorOptions[],
    },
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

// Handle SIGINT and SIGTERM for better dev experience (Ctrl+C)
process.on("SIGINT", () => {
  app.quit();
});

process.on("SIGTERM", () => {
  app.quit();
});

app.on("before-quit", async () => {
  isQuitting = true;
  store.setOpenProjects(
    Array.from(windowProjects.values()).map((p) => p || ""),
  );
  graphSnapshotManager.dispose();
  if (backendProcess) {
    backendProcess.kill();
    backendProcess = null;
  }
});

app.on("will-quit", async () => {
  isQuitting = true;
  store.setOpenProjects(
    Array.from(windowProjects.values()).map((p) => p || ""),
  );
  graphSnapshotManager.dispose();
});

app.on("activate", () => {
  // On OS X it's common to re-create a window in the app when the
  // dock icon is clicked and there are no other windows open.
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

app.whenReady().then(() => {
  createMenu();
  startBackend();
  applyTheme(store.getGlobalConfig().theme);

  if (process.platform === "darwin") {
    const dockMenu = Menu.buildFromTemplate([
      {
        label: "New Window",
        click() {
          createWindow(undefined, true);
        },
      },
    ]);
    app.dock?.setMenu(dockMenu);
  }

  const openProjects = store.getOpenProjects();
  if (openProjects.length > 0) {
    openProjects.forEach((project) => {
      createWindow(project || undefined);
    });
  } else {
    createWindow();
  }
});

ipcMain.handle("run-cli", async (_: IpcMainInvokeEvent, command: string) => {
  return new Promise((resolve, reject) => {
    exec(command, (error, stdout, stderr) => {
      if (error) reject(error.message);
      else resolve(stdout || stderr);
    });
  });
});

let firstOpen = true;
ipcMain.handle(
  "open-vscode",
  async (
    _: IpcMainInvokeEvent,
    filePath: string,
    projectRoot?: string,
    line?: number,
    column?: number,
  ) => {
    return new Promise((resolve, reject) => {
      let absolutePath = filePath;
      if (projectRoot) {
        // If the path is already absolute and starts with the project root, use it as is.
        // Otherwise, join it with the project root. This handles root-relative paths like /src/...
        absolutePath =
          path.isAbsolute(filePath) && filePath.startsWith(projectRoot)
            ? filePath
            : path.join(projectRoot, filePath);
      }

      let location = absolutePath;
      if (line != null) {
        location += `:${line}`;
        if (column != null) {
          location += `:${column}`;
        }
      }

      let cmd = `code -g ${location}`;

      if (firstOpen) {
        // handle for windows and linux
        if (os.platform() === "darwin") {
          // cmd = `open -a "Visual Studio Code" --args -g ${path}`;
          cmd += `\nosascript -e 'tell application "Visual Studio Code" to activate'`;
        }
        firstOpen = false;
      }

      exec(cmd, (error, stdout, stderr) => {
        if (error) reject(error.message);
        else resolve(stdout || stderr);
      });
    });
  },
);

ipcMain.handle("select-directory", async (event: IpcMainInvokeEvent) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showOpenDialog(win!, {
    properties: ["openDirectory"],
  });
  if (result.canceled) {
    return null;
  }
  return result.filePaths[0];
});

ipcMain.handle("get-recent-projects", () => {
  return store.getRecentProjects();
});

ipcMain.handle(
  "read-source-file",
  async (_: IpcMainInvokeEvent, projectRoot: string, filePath: string) => {
    // If the path is already absolute and starts with the project root, use it as is.
    // Otherwise, join it with the project root. This handles root-relative paths like /src/...
    const absolutePath =
      path.isAbsolute(filePath) && filePath.startsWith(projectRoot)
        ? filePath
        : path.join(projectRoot, filePath);

    return {
      path: filePath,
      content: fs.readFileSync(absolutePath, "utf8"),
    };
  },
);

ipcMain.handle(
  "set-last-project",
  (event: IpcMainInvokeEvent, path: string | null) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (window) {
      if (path) {
        // Check if already open in ANOTHER window
        for (const [id, p] of windowProjects.entries()) {
          if (p === path && id !== window.id) {
            const existingWindow = BrowserWindow.fromId(id);
            if (existingWindow) {
              existingWindow.focus();
              window.close();
              return true;
            }
          }
        }
        windowProjects.set(window.id, path);
      } else {
        windowProjects.delete(window.id);
      }
      store.setOpenProjects(
        Array.from(windowProjects.values()).map((p) => p || ""),
      );
    }
    return false;
  },
);

ipcMain.handle(
  "check-project-status",
  async (_: IpcMainInvokeEvent, directoryPath: string) => {
    return requestBackend("check_project_status", {
      projectPath: directoryPath,
    });
  },
);

ipcMain.handle(
  "deepen-all",
  async (_: IpcMainInvokeEvent, directoryPath: string) => {
    return requestBackend("deepen_all", {
      projectPath: directoryPath,
    });
  },
);

ipcMain.handle(
  "save-project-config",
  async (
    _: IpcMainInvokeEvent,
    { config, directoryPath }: { config: NexiqConfig; directoryPath: string },
  ) => {
    const result = await requestBackend("save_project_config", {
      projectPath: directoryPath,
      config,
    });
    if (result.success) {
      store.addRecentProject(directoryPath);
    }
    return result.success;
  },
);

ipcMain.handle("set-project", (_: IpcMainInvokeEvent, _path: string) => {
  // We can store it per-window if needed, but for now we'll rely on the renderer
  // and query params for the initial path.
  // If we need to track current project in main, we should use a Map<windowId, path>
});

ipcMain.handle(
  "git-status",
  async (_: IpcMainInvokeEvent, projectRoot: string): Promise<GitStatus> => {
    return requestBackend("git_status", {
      projectPath: projectRoot,
    });
  },
);

ipcMain.handle(
  "git-log",
  async (
    _: IpcMainInvokeEvent,
    projectRoot: string,
    options: number | { limit?: number; path?: string } = 50,
  ): Promise<GitCommit[]> => {
    return requestBackend("git_log", {
      projectPath: projectRoot,
      options,
    });
  },
);

ipcMain.handle(
  "git-diff",
  async (
    _: IpcMainInvokeEvent,
    projectRoot: string,
    options: {
      file?: string;
      commit?: string;
      baseCommit?: string;
      staged?: boolean;
    },
  ): Promise<GitFileDiff[]> => {
    return requestBackend("git_diff", {
      projectPath: projectRoot,
      options,
    });
  },
);

ipcMain.handle(
  "analyze-project",
  async (
    _: IpcMainInvokeEvent,
    analysisPaths: string | string[],
    projectPath: string,
  ) => {
    const paths = Array.isArray(analysisPaths)
      ? analysisPaths
      : [analysisPaths];
    await resolveSqlitePath(projectPath, undefined, paths);
    return path.basename(paths[0] || projectPath);
  },
);

ipcMain.handle(
  "get-analysis-errors",
  async (_: IpcMainInvokeEvent, projectRoot: string, analysisPath?: string) => {
    let sqlitePath = projectSqlitePaths.get(analysisPath || projectRoot);
    if (!sqlitePath) {
      const resolved = await resolveSqlitePath(
        projectRoot,
        analysisPath === projectRoot ? undefined : analysisPath,
      );
      sqlitePath = resolved.sqlitePath;
    }

    if (!sqlitePath || !fs.existsSync(sqlitePath)) {
      return {
        fileErrors: [],
        resolveErrors: [],
      };
    }

    const db = new Database(sqlitePath, { readonly: true });
    try {
      const fileErrors = db
        .prepare(
          "SELECT * FROM file_analysis_errors ORDER BY created_at DESC, file_path ASC",
        )
        .all();
      const resolveErrors = db
        .prepare(
          "SELECT * FROM resolve_errors ORDER BY created_at DESC, file_path ASC",
        )
        .all();

      return {
        fileErrors,
        resolveErrors,
      };
    } finally {
      db.close();
    }
  },
);

ipcMain.handle(
  "generate-view",
  async (_: IpcMainInvokeEvent, args: GenerateViewRequest) => {
    return openInlineLargeData({
      kind: "view-result",
      projectRoot: args.projectRoot,
      analysisPath: args.analysisPath,
      selectedCommit: args.selectedCommit,
      subPath: args.subPath,
      view: args.view,
      refreshHandle: args.refreshHandle,
      lazy: args.lazy,
      expandedIds: args.expandedIds,
    });
  },
);

ipcMain.handle("debug-get-view-registry", async () => {
  return getSerializedViewRegistry();
});

ipcMain.handle("get-node-types", async () => {
  return getRegisteredNodeTypes();
});

async function resolveSqlitePath(
  projectRoot: string,
  analysisPath?: string,
  analysisPaths?: string[],
) {
  const rawPaths =
    analysisPaths && analysisPaths.length > 0
      ? [...analysisPaths].sort()
      : analysisPath
        ? [analysisPath]
        : [projectRoot];

  // Convert absolute paths to relative to projectRoot for the backend if they are inside projectRoot
  const paths = rawPaths.map((p) => {
    if (path.isAbsolute(p) && p.startsWith(projectRoot)) {
      const relative = path.relative(projectRoot, p);
      return relative === "" ? projectRoot : relative;
    }
    return p;
  });

  const targetId =
    paths.length === 1 && paths[0] === projectRoot
      ? projectRoot
      : `${projectRoot}:${paths.join(",")}`;

  let sqlitePath = projectSqlitePaths.get(targetId);

  if (!sqlitePath || !fs.existsSync(sqlitePath)) {
    if (!pendingProjectOpens.has(targetId)) {
      const promise = requestBackend("open_project", {
        projectPath: projectRoot,
        subProject:
          paths.length === 1 && paths[0] !== projectRoot ? paths[0] : undefined,
        subProjects:
          paths.length > 1 || (paths.length === 1 && paths[0] !== projectRoot)
            ? paths
            : undefined,
      }).then((response) => {
        const result = response as { sqlitePath: string };
        if (result?.sqlitePath) {
          sqlitePath = result.sqlitePath;
          projectSqlitePaths.set(targetId, sqlitePath);
        }
        return result;
      }).finally(() => {
        pendingProjectOpens.delete(targetId);
      });
      pendingProjectOpens.set(targetId, promise);
    }
    const response = await pendingProjectOpens.get(targetId)!;
    if (response?.sqlitePath) {
      sqlitePath = response.sqlitePath;
    }
  }

  if (!sqlitePath || !fs.existsSync(sqlitePath)) {
    throw new Error(`SQLite database not found for paths: ${paths.join(", ")}`);
  }

  return { targetPath: targetId, sqlitePath };
}

function getGitCommitSnapshotKey(
  projectRoot: string,
  commitHash: string,
  subProject?: string,
) {
  return `${projectRoot}::${commitHash}::${subProject || ""}`;
}

async function resolveGitCommitSnapshotPath(
  projectRoot: string,
  commitHash: string,
  subProject?: string,
) {
  const key = getGitCommitSnapshotKey(projectRoot, commitHash, subProject);
  let sqlitePath = gitCommitSnapshotPaths.get(key);

  if (!sqlitePath || !fs.existsSync(sqlitePath)) {
    const response = (await requestBackend("git_analyze_commit", {
      projectPath: projectRoot,
      commitHash,
      subProject,
    })) as unknown as { sqlitePath: string };
    if (response?.sqlitePath) {
      const sp = response.sqlitePath;
      sqlitePath = sp;
      gitCommitSnapshotPaths.set(key, sp);
    }
  }

  if (!sqlitePath || !fs.existsSync(sqlitePath)) {
    throw new Error(`SQLite database not found for git commit: ${commitHash}`);
  }

  return { key, sqlitePath };
}

async function resolveLargeDataSnapshotPath(request: GraphSnapshotPortRequest) {
  if (request.kind === "graph") {
    const { targetPath, sqlitePath } = await resolveSqlitePath(
      request.projectRoot,
      request.analysisPath,
      request.analysisPaths,
    );
    return {
      kind: request.kind,
      key: targetPath,
      sqlitePath,
    };
  }

  if (!request.commitHash) {
    throw new Error("commitHash is required for git commit analysis snapshots");
  }

  const { key, sqlitePath } = await resolveGitCommitSnapshotPath(
    request.projectRoot,
    request.commitHash,
    request.subProject || request.subPath,
  );
  return {
    kind: request.kind,
    key,
    sqlitePath,
  };
}

ipcMain.on("large-data-connect", (event) => {
  const [port] = event.ports as MessagePortMain[];
  if (!port) {
    return;
  }
  graphSnapshotManager.attachPort(event.sender, port);
});

ipcMain.on("graph-snapshot-connect", (event) => {
  const [port] = event.ports as MessagePortMain[];
  if (!port) {
    return;
  }
  graphSnapshotManager.attachPort(event.sender, port);
});

ipcMain.handle(
  "open-inline-large-data",
  async (
    _: IpcMainInvokeEvent,
    args: LargeDataRequestArgs & { kind: LargeDataKind },
  ) => {
    return openInlineLargeData(args);
  },
);

ipcMain.handle(
  "get-inline-large-data-handle",
  async (
    _: IpcMainInvokeEvent,
    args: LargeDataRequestArgs & { kind: LargeDataKind },
  ) => {
    if (args.kind === "graph" || args.kind === "git-commit-analysis") {
      throw new Error(`Use port-backed large data for ${args.kind}`);
    }

    const key =
      args.kind === "diff-analysis"
        ? getDiffAnalysisKey(
            args.projectRoot,
            args.selectedCommit,
            args.subPath,
          )
        : getViewResultKey({
            projectRoot: args.projectRoot,
            analysisPath: args.analysisPath,
            analysisPaths: args.analysisPaths,
            selectedCommit: args.selectedCommit,
            subPath: args.subPath,
            view: args.view!,
            refreshHandle: args.refreshHandle,
            lazy: args.lazy,
            expandedIds: args.expandedIds,
          });
    const cached = inlineLargeDataHandles.get(
      getInlineHandleId(args.kind, key),
    );
    if (cached) {
      touchInlineHandle(getInlineHandleId(args.kind, key));
      return buildHandleFromEntry(cached);
    }
    return openInlineLargeData(args);
  },
);

ipcMain.handle(
  "refresh-large-data",
  async (
    _: IpcMainInvokeEvent,
    args: {
      kind: LargeDataKind;
      projectRoot: string;
      analysisPath?: string;
      commitHash?: string;
      subPath?: string;
      selectedCommit?: string | null;
      view?: GenerateViewRequest["view"];
      refreshHandle?: boolean;
    },
  ) => {
    if (args.kind === "diff-analysis" || args.kind === "view-result") {
      await openInlineLargeData({
        ...args,
        refreshHandle: true,
      });
      return;
    }
    const { key, sqlitePath } = await resolveLargeDataSnapshotPath({
      type: "open",
      requestId: "refresh",
      ...args,
    });
    await graphSnapshotManager.refresh(args.kind, key, sqlitePath);
  },
);

ipcMain.handle(
  "refresh-graph-snapshot",
  async (
    _: IpcMainInvokeEvent,
    args: {
      projectRoot: string;
      analysisPath?: string;
      analysisPaths?: string[];
    },
  ) => {
    const { targetPath, sqlitePath } = await resolveSqlitePath(
      args.projectRoot,
      args.analysisPath,
    );
    await graphSnapshotManager.refresh("graph", targetPath, sqlitePath);
  },
);

ipcMain.handle(
  "git-analyze-commit",
  async (
    _: IpcMainInvokeEvent,
    projectRoot: string,
    commitHash: string,
    subPath?: string,
  ): Promise<SharedLargeDataHandle> => {
    const { key, sqlitePath } = await resolveGitCommitSnapshotPath(
      projectRoot,
      commitHash,
      subPath,
    );
    return graphSnapshotManager.open("git-commit-analysis", key, sqlitePath);
  },
);

ipcMain.handle(
  "analyze-diff",
  async (
    _: IpcMainInvokeEvent,
    dataA: DatabaseData,
    dataB: DatabaseData,
  ): Promise<DatabaseData> => {
    const added: string[] = [];
    const modified: string[] = [];
    const deleted: string[] = [];

    const mapA = new Map(dataA.entities.map((e) => [e.id, e]));
    const mapB = new Map(dataB.entities.map((e) => [e.id, e]));

    for (const [id, entityB] of mapB.entries()) {
      if (!mapA.has(id)) {
        added.push(id);
      } else {
        const entityA = mapA.get(id);
        if (entityA && entityA.data_json !== entityB.data_json) {
          modified.push(id);
        }
      }
    }

    for (const id of mapA.keys()) {
      if (!mapB.has(id)) {
        deleted.push(id);
      }
    }

    return {
      ...dataB,
      diff: {
        added,
        modified,
        deleted,
      },
    };
  },
);

ipcMain.handle(
  "read-state",
  async (_: IpcMainInvokeEvent, projectRoot: string) => {
    const statePath = path.join(projectRoot, ".nexiq", "state.json");
    if (fs.existsSync(statePath)) {
      try {
        return JSON.parse(fs.readFileSync(statePath, "utf-8"));
      } catch (e) {
        console.error("Failed to parse state file", e);
      }
    }
    return null;
  },
);

ipcMain.handle(
  "save-state",
  async (_: IpcMainInvokeEvent, projectRoot: string, state: AppStateData) => {
    try {
      const dotDir = path.join(projectRoot, ".nexiq");
      if (!fs.existsSync(dotDir)) {
        fs.mkdirSync(dotDir, { recursive: true });
      }
      fs.writeFileSync(
        path.join(dotDir, "state.json"),
        JSON.stringify(state, null, 2),
      );
      return true;
    } catch (e) {
      console.error("Failed to save state file", e);
      return false;
    }
  },
);

ipcMain.handle(
  "update-graph-position",
  async (
    _: IpcMainInvokeEvent,
    projectRoot: string,
    viewName: string,
    positions: UIStateMap,
  ) => {
    try {
      const dotDir = path.join(projectRoot, ".nexiq");
      if (!fs.existsSync(dotDir)) {
        fs.mkdirSync(dotDir, { recursive: true });
      }
      const uiSqlitePath = path.join(dotDir, "ui_state.sqlite");
      const db = new Database(uiSqlitePath);
      try {
        const uiDb = new UISqliteDB(db);
        uiDb.saveUIState(positions, viewName);
        return true;
      } finally {
        db.close();
      }
    } catch (e) {
      console.error("Failed to save UI state to sqlite", e);
      return false;
    }
  },
);

ipcMain.handle(
  "get-graph-position",
  async (
    _: IpcMainInvokeEvent,
    projectRoot: string,
    viewName: string,
  ): Promise<UIStateMap> => {
    try {
      const uiSqlitePath = path.join(projectRoot, ".nexiq", "ui_state.sqlite");
      if (!fs.existsSync(uiSqlitePath)) {
        return {};
      }
      const db = new Database(uiSqlitePath);
      try {
        const uiDb = new UISqliteDB(db);
        return uiDb.getUIState(viewName);
      } finally {
        db.close();
      }
    } catch (e) {
      console.error("Failed to get UI state from sqlite", e);
      return {};
    }
  },
);

ipcMain.handle(
  "get-project-icon",
  async (
    _: IpcMainInvokeEvent,
    projectRoot: string,
  ): Promise<string | null> => {
    const response = await requestBackend("get_project_icon", {
      projectPath: projectRoot,
    });
    const iconPath = response?.icon;

    if (
      iconPath &&
      typeof iconPath === "string" &&
      !iconPath.startsWith("data:") &&
      path.isAbsolute(iconPath)
    ) {
      if (fs.existsSync(iconPath)) {
        try {
          const ext = path.extname(iconPath).toLowerCase().slice(1);
          const buffer = fs.readFileSync(iconPath);
          const mimeType = ext === "svg" ? "image/svg+xml" : `image/${ext}`;
          return `data:${mimeType};base64,${buffer.toString("base64")}`;
        } catch (e) {
          console.error("Failed to read project icon file:", e);
        }
      }
    }

    return iconPath || null;
  },
);

ipcMain.handle("get-global-config", async () => {
  return store.getGlobalConfig();
});

ipcMain.handle(
  "save-global-config",
  async (_: IpcMainInvokeEvent, config: GlobalSettings) => {
    store.saveGlobalConfig(config);
    if (config.theme) {
      applyTheme(config.theme);
    }
    return true;
  },
);

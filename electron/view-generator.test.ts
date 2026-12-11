import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type GraphViewResult, type GraphViewTask } from "@nexiq/extension-sdk";
import { createAnalysisSourceTables } from "@nexiq/shared";
import type { TaskContext } from "../src/views/types";
import { getTasksForView } from "../src/views/registry";

const { mockReadGraphSnapshotFromSqlite, mockOpenUnifiedDatabase, mockExecSync } =
  vi.hoisted(() => ({
    mockReadGraphSnapshotFromSqlite: vi.fn(),
    mockOpenUnifiedDatabase: vi.fn(),
    mockExecSync: vi.fn(),
  }));

vi.mock("node:child_process", () => ({
  execSync: mockExecSync,
}));

vi.mock("./graph-snapshot-db", () => ({
  readGraphSnapshotFromSqlite: mockReadGraphSnapshotFromSqlite,
  openUnifiedDatabase: mockOpenUnifiedDatabase,
}));

vi.mock("../src/views/registry", () => ({
  getTasksForView: vi.fn(() => [
    {
      id: "test-task",
      priority: 1,
      run: (_data: GraphViewResult): GraphViewResult => ({
        nodes: [
          { id: "symbol:App", name: "App", ui: { existing: true }, radius: 20 },
        ],
        edges: [],
        combos: [
          {
            id: "combo:Main",
            name: "Main",
            radius: 40,
            collapsedRadius: 40,
            expandedRadius: 100,
          },
        ],
        typeData: {},
      }),
    },
  ]),
  registerTask: vi.fn(),
  serializeRegistry: vi.fn(() => ({
    registry: {
      component: [{ id: "test-task", priority: 1 }],
    },
  })),
}));

import { generateGraphView, getSerializedViewRegistry } from "./view-generator";

describe("view-generator", () => {
  let tempDir: string | undefined;

  afterEach(() => {
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  beforeEach(() => {
    mockReadGraphSnapshotFromSqlite.mockReset();
    mockOpenUnifiedDatabase.mockReset();
    mockExecSync.mockReset();
    mockOpenUnifiedDatabase.mockReturnValue({
      prepare: vi.fn().mockReturnValue({ all: vi.fn().mockReturnValue([]) }),
      close: vi.fn(),
    });
  });

  it("skips global CLI discovery when only built-in extensions are used", async () => {
    mockReadGraphSnapshotFromSqlite.mockReturnValue({
      packages: [],
      package_dependencies: [],
      files: [],
      entities: [],
      scopes: [],
      symbols: [],
      renders: [],
      exports: [],
      relations: [],
      uiState: {},
    });

    await generateGraphView({
      sqlitePath: "/tmp/test.sqlite",
      projectRoot: "/repo",
      view: "component",
    });

    expect(mockExecSync).not.toHaveBeenCalled();
  });

  it("generates graph view for sqlite-backed generation", async () => {
    mockReadGraphSnapshotFromSqlite.mockReturnValue({
      packages: [],
      package_dependencies: [],
      files: [],
      entities: [],
      scopes: [],
      symbols: [],
      renders: [],
      exports: [],
      relations: [],
      uiState: {},
    });

    const result = await generateGraphView({
      sqlitePath: "/tmp/test.sqlite",
      projectRoot: "/repo",
      view: "component",
    });

    expect(result.result.nodes[0]).toMatchObject({
      id: "symbol:App",
      radius: 20,
    });
  });

  it("supports repeated sqlite-backed generation", async () => {
    mockReadGraphSnapshotFromSqlite.mockReturnValue({
      packages: [],
      package_dependencies: [],
      files: [],
      entities: [],
      scopes: [],
      symbols: [],
      renders: [],
      exports: [],
      relations: [],
      uiState: {},
    });

    const first = await generateGraphView({
      sqlitePath: "/tmp/test.sqlite",
      projectRoot: "/repo",
      view: "component",
    });
    const second = await generateGraphView({
      sqlitePath: "/tmp/test.sqlite",
      projectRoot: "/repo",
      view: "component",
    });

    expect(first.result.nodes[0]?.id).toBe("symbol:App");
    expect(second.result.nodes[0]?.id).toBe("symbol:App");
  });

  it("supports generation from snapshot data", async () => {
    const result = await generateGraphView({
      projectRoot: "/repo",
      view: "component",
      snapshotData: {
        packages: [],
        package_dependencies: [],
        files: [],
        entities: [],
        scopes: [],
        symbols: [],
        renders: [],
        exports: [],
        relations: [],
        uiState: {},
      },
    });

    expect(result.result.nodes[0]).toMatchObject({
      id: "symbol:App",
      radius: 20,
    });
  });

  it("runs view tasks for non-component lazy requests", async () => {
    const run = vi.fn(
      (res: GraphViewResult): GraphViewResult => ({
        ...res,
        nodes: [{ id: "route:root", name: "Root", radius: 22 }],
      }),
    );
    vi.mocked(getTasksForView).mockReturnValueOnce([
      { id: "router-task", priority: 1, run },
    ] as GraphViewTask[]);

    const result = await generateGraphView({
      projectRoot: "/repo",
      view: "router",
      lazy: true,
      expandedIds: [],
      snapshotData: {
        packages: [],
        package_dependencies: [],
        files: [],
        entities: [],
        scopes: [],
        symbols: [],
        renders: [],
        exports: [],
        relations: [],
        uiState: {},
      },
    });

    expect(run).toHaveBeenCalled();
    expect(result.result.nodes[0]?.id).toBe("route:root");
    expect(result.result.combos).toHaveLength(0);
  });

  it("runs lazy component scope expansion through the lazy task hook", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-view-"));
    tempDir = dir;
    const lazyDbPath = path.join(dir, "lazy.sqlite");
    const lazyDb = new Database(lazyDbPath);
    createAnalysisSourceTables(lazyDb);
    lazyDb.close();
    const runLazySqlite = vi.fn().mockResolvedValue(undefined);
    const runSqlite = vi.fn().mockResolvedValue(undefined);
    vi.mocked(getTasksForView).mockReturnValueOnce([
      { id: "component-task", priority: 1, runLazySqlite, runSqlite },
    ] as unknown as GraphViewTask[]);

    await generateGraphView({
      sqlitePath: lazyDbPath,
      projectRoot: "/repo",
      view: "component",
      lazy: true,
      expandedIds: ["scope:block:abc"],
    });

    expect(runLazySqlite).toHaveBeenCalledTimes(1);
    expect(runLazySqlite.mock.calls[0]?.[0]).toMatchObject({
      lazy: true,
      expandedIds: ["scope:block:abc"],
      sourceDbPath: lazyDbPath,
    });
    expect(runSqlite).not.toHaveBeenCalled();
  });

  it("runs view tasks for non-component package expansion", async () => {
    const run = vi.fn(
      (res: GraphViewResult): GraphViewResult => ({
        ...res,
        nodes: [{ id: "route:layout", name: "Layout", radius: 18 }],
      }),
    );
    vi.mocked(getTasksForView).mockReturnValueOnce([
      { id: "router-task", priority: 1, run },
    ] as GraphViewTask[]);

    const result = await generateGraphView({
      projectRoot: "/repo",
      view: "router",
      lazy: true,
      expandedIds: ["package:app"],
      snapshotData: {
        packages: [],
        package_dependencies: [],
        files: [],
        entities: [],
        scopes: [],
        symbols: [],
        renders: [],
        exports: [],
        relations: [],
        uiState: {},
      },
    });

    expect(run).toHaveBeenCalled();
    expect(result.result.nodes[0]?.id).toBe("route:layout");
    expect(result.result.combos).toHaveLength(0);
  });

  it("preserves contract columns when aggregating package databases", async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-view-"));
    const packageDbPath = path.join(tempDir, "package.sqlite");
    const rootDbPath = path.join(tempDir, "root.sqlite");

    const packageDb = new Database(packageDbPath);
    createAnalysisSourceTables(packageDb);
    packageDb
      .prepare(
        "INSERT INTO packages (id, name, version, path) VALUES ('app', 'app', '1.0.0', 'pkg')",
      )
      .run();
    packageDb
      .prepare(
        "INSERT INTO files (id, path, package_id, hash, fingerprint) VALUES (1, '/src/App.tsx', 'app', 'h', 'f')",
      )
      .run();
    packageDb
      .prepare(
        "INSERT INTO scopes (id, file_id, parent_ref, kind) VALUES ('scope:block:a', 1, 'scope:block:parent', 'function')",
      )
      .run();
    packageDb
      .prepare(
        "INSERT INTO exports (id, scope_id, name, is_default, export_kind) VALUES ('export:1', 'scope:block:a', 'thing', 0, 'named')",
      )
      .run();
    packageDb
      .prepare(
        "INSERT INTO relations (file_id, from_id, to_id, kind, line, column) VALUES (1, 'symbol:1', 'symbol:2', 'imports', 1, 2)",
      )
      .run();
    packageDb.close();

    const rootDb = new Database(rootDbPath);
    rootDb.exec(`
      CREATE TABLE workspace_packages (
        package_id TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        db_path TEXT NOT NULL,
        name TEXT NOT NULL,
        version TEXT NOT NULL
      )
    `);
    rootDb
      .prepare(
        "INSERT INTO workspace_packages (package_id, path, db_path, name, version) VALUES ('app', 'pkg', ?, 'app', '1.0.0')",
      )
      .run(packageDbPath);
    rootDb.close();

    mockOpenUnifiedDatabase.mockImplementation(
      (sqlitePath: string) => new Database(sqlitePath, { readonly: true }),
    );

    let aggregated:
      | {
          parentRef: string | null;
          exportKind: string | null;
          relationFileId: number | null;
        }
      | undefined;
    const runSqlite = vi.fn(async (context: TaskContext) => {
      if (!context.db) {
        throw new Error("expected sqlite task context to provide a db");
      }
      const db = context.db;
      const scope = db
        .prepare(
          "SELECT parent_ref FROM scopes WHERE id = 'workspace:app:scope:block:a'",
        )
        .get() as { parent_ref: string | null } | undefined;
      const exported = db
        .prepare(
          "SELECT export_kind FROM exports WHERE id = 'workspace:app:export:1'",
        )
        .get() as { export_kind: string | null } | undefined;
      const relation = db
        .prepare(
          "SELECT file_id FROM relations WHERE from_id = 'workspace:app:symbol:1'",
        )
        .get() as { file_id: number | null } | undefined;
      aggregated = {
        parentRef: scope?.parent_ref ?? null,
        exportKind: exported?.export_kind ?? null,
        relationFileId: relation?.file_id ?? null,
      };
    });
    vi.mocked(getTasksForView).mockReturnValueOnce([
      { id: "contract-task", priority: 1, runSqlite },
    ] as unknown as GraphViewTask[]);

    await generateGraphView({
      sqlitePath: rootDbPath,
      projectRoot: tempDir,
      view: "component",
    });

    expect(aggregated).toEqual({
      parentRef: "workspace:app:scope:block:parent",
      exportKind: "named",
      relationFileId: 1_000_001,
    });
  });

  it("preserves appearanceOverride in nodes", async () => {
    vi.mocked(getTasksForView).mockReturnValue([
      {
        id: "override-task",
        priority: 1,
        run: (res: GraphViewResult): GraphViewResult => ({
          ...res,
          nodes: [
            {
              id: "node:1",
              name: "Node 1",
              appearanceOverride: { color: "red", radius: 50 },
              radius: 50,
            },
          ],
        }),
      },
    ] as GraphViewTask[]);

    const result = await generateGraphView({
      projectRoot: "/repo",
      view: "component",
      sqlitePath: "/tmp/test.sqlite",
    });

    expect(result.result.nodes[0]).toMatchObject({
      id: "node:1",
      radius: 50,
      appearanceOverride: { color: "red", radius: 50 },
    });
  });

  it("preserves appearanceOverride in combos", async () => {
    vi.mocked(getTasksForView).mockReturnValue([
      {
        id: "combo-task",
        priority: 1,
        run: (res: GraphViewResult): GraphViewResult => ({
          ...res,
          combos: [
            {
              id: "combo:1",
              name: "Combo 1",
              appearanceOverride: { collapsedRadius: 60, expandedRadius: 120 },
              collapsedRadius: 60,
              expandedRadius: 120,
            },
          ],
        }),
      },
    ] as GraphViewTask[]);

    const result = await generateGraphView({
      projectRoot: "/repo",
      view: "component",
      sqlitePath: "/tmp/test.sqlite",
    });

    expect(result.result.combos[0]).toMatchObject({
      id: "combo:1",
      collapsedRadius: 60,
      expandedRadius: 120,
    });
  });

  it("serializes the backend registry for devtools", () => {
    expect(getSerializedViewRegistry()).toEqual({
      registry: {
        component: [{ id: "test-task", priority: 1 }],
      },
    });
  });
});

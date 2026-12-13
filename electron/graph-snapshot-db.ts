import Database from "better-sqlite3";
import fs from "fs";
import { inflateRawSync } from "zlib";

// Row-payload dictionary: MUST match ROW_PAYLOAD_DICTIONARY in
// @nexiq/shared db/sqlite.ts (this app pins a published shared version
// without the decoder, so it is duplicated here with the marker byte).
const ROW_PAYLOAD_DICTIONARY = Buffer.from(
  '{"usageId":"","ownerId":"","ownerKind":"component","accessPath":[],"isOptional":false,"isComputed":false,"displayLabel":""}' +
    '{"name":"","hash":"","dependencies":{},"loc":{"line":0,"column":0},"parentId":"","scopeId":"","isStatic":false,"memberKind":"","declarationKind":"const","type":"function","kind":"variable","file":"","id":"","var":{},"children":{},"render":null,"__childrenIds":[],"__renderId":null}' +
    '{"type":"identifier","refType":"named","symbol_id":"","entity_id":"","instanceId":"","srcId":"","tag":"","kind":"normal","data":null,"value":null}',
  "utf8",
);

function decodeRowPayload(value: unknown): unknown {
  if (!Buffer.isBuffer(value)) return value;
  if (value.length > 0 && value[0] === 1) {
    return inflateRawSync(value.subarray(1), {
      dictionary: ROW_PAYLOAD_DICTIONARY,
    }).toString("utf8");
  }
  return value.toString("utf8");
}
import type {
  EntityRow,
  ExportRow,
  FileRow,
  PackageDependencyRow,
  PackageRow,
  RelationRow,
  RenderRow,
  ScopeRow,
  SymbolRow,
} from "@nexiq/shared";
import type { GraphSnapshotData } from "../src/graph-snapshot/types";
import path from "path";

interface WorkspacePackageRow {
  path: string;
  db_path: string;
  package_id: string;
  name: string;
  version: string | null;
}

function tableExists(db: Database.Database, name: string): boolean {
  const row = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?",
    )
    .get(name) as { name: string } | undefined;
  return !!row;
}

function requiredRows<T>(db: Database.Database, table: string): T[] {
  return db.prepare(`SELECT * FROM ${table}`).all() as T[];
}

/**
 * Relations endpoints are id_map integers in schema v21+ caches;
 * reconstruct the logical TEXT ids. Falls back to a plain scan for
 * older caches without an id_map table.
 */
const idTextByDb = new WeakMap<Database.Database, Map<number, string>>();

/** Reconstruct TEXT ids in rows fetched from interned (v21+) caches. */
function demapRows<T extends object>(
  db: Database.Database,
  rows: T[],
  cols: readonly string[],
): T[] {
  if (!tableExists(db, "id_map")) return rows;
  let byN = idTextByDb.get(db);
  if (!byN) {
    byN = new Map();
    for (const r of db.prepare("SELECT n, txt FROM id_map").all() as {
      n: number;
      txt: string;
    }[]) {
      byN.set(r.n, r.txt);
    }
    idTextByDb.set(db, byN);
  }
  return rows.map((row) => {
    const out: Record<string, unknown> = {
      ...(row as Record<string, unknown>),
    };
    for (const col of cols) {
      const v = out[col];
      if (col === "data_json" && Buffer.isBuffer(v)) {
        out[col] = decodeRowPayload(v);
      } else if (typeof v === "number") {
        out[col] = byN!.get(v) ?? v;
      }
    }
    return out as T;
  });
}

function relationRows(db: Database.Database): RelationRow[] {
  if (!tableExists(db, "id_map")) {
    return requiredRows<RelationRow>(db, "relations");
  }
  const rows = db
    .prepare(
      `SELECT r.file_id, mf.txt AS from_id, mt.txt AS to_id,
              r.kind, r.line, r.column, r.data_json
       FROM relations r
       JOIN id_map mf ON mf.n = r.from_id
       JOIN id_map mt ON mt.n = r.to_id`,
    )
    .all() as RelationRow[];
  for (const row of rows) {
    if (Buffer.isBuffer(row.data_json)) {
      row.data_json = decodeRowPayload(row.data_json) as string;
    }
  }
  return rows;
}

function optionalRows<T>(db: Database.Database, table: string): T[] {
  if (!tableExists(db, table)) {
    return [];
  }
  return db.prepare(`SELECT * FROM ${table}`).all() as T[];
}

export interface ReadOptions {
  includePackages?: boolean;
  includePackageDependencies?: boolean;
  includeFiles?: boolean;
  includeEntities?: boolean;
  includeScopes?: boolean;
  includeSymbols?: boolean;
  includeRenders?: boolean;
  includeExports?: boolean;
  includeRelations?: boolean;
}

export function openUnifiedDatabase(
  sqlitePath: string,
  _analysisPaths?: string[],
  options: { readonly?: boolean } = { readonly: true },
): Database.Database {
  // Ensure absolute path resolution for reliable access in workers
  const absolutePath = path.isAbsolute(sqlitePath)
    ? sqlitePath
    : path.resolve(process.cwd(), sqlitePath);

  if (!fs.existsSync(absolutePath)) {
    throw new Error(`SQLite database file does not exist at: ${absolutePath}`);
  }

  if (!options.readonly) {
    console.warn(
      `[SQLite] Opening database at ${absolutePath} with write permissions. This is discouraged for view generation; use in-memory buffers instead.`,
    );
  }

  try {
    return new Database(absolutePath, options);
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error(
      `[SQLite Error] Failed to open database at ${absolutePath}: ${errorMsg}`,
    );
    throw new Error(
      `Unable to open database file at ${absolutePath}: ${errorMsg}`,
    );
  }
}

export function readGraphSnapshotFromSqlite(
  sqlitePath: string,
  analysisPaths?: string[],
  options: ReadOptions = {
    includePackages: true,
    includePackageDependencies: true,
    includeFiles: true,
    includeEntities: true,
    includeScopes: true,
    includeSymbols: true,
    includeRenders: true,
    includeExports: true,
    includeRelations: true,
  },
): GraphSnapshotData {
  const absolutePath = path.isAbsolute(sqlitePath)
    ? sqlitePath
    : path.resolve(process.cwd(), sqlitePath);

  if (!fs.existsSync(absolutePath)) {
    throw new Error(
      `SQLite database file does not exist at: ${absolutePath} (readGraphSnapshotFromSqlite)`,
    );
  }

  const db = new Database(absolutePath, { readonly: true });
  try {
    // Check if this is a workspace database
    if (tableExists(db, "workspace_packages")) {
      const workspacePackages = optionalRows<WorkspacePackageRow>(
        db,
        "workspace_packages",
      );
      const filteredPackages =
        analysisPaths && analysisPaths.length > 0
          ? workspacePackages.filter((p) => analysisPaths.includes(p.path))
          : workspacePackages;

      const aggregated: GraphSnapshotData = {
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
        diff: undefined,
      };

      // Read each package database
      filteredPackages.forEach((pkg, index) => {
        if (!fs.existsSync(pkg.db_path)) {
          console.warn(
            `[SQLite] Package database not found at ${pkg.db_path} for package ${pkg.name}`,
          );
          return;
        }

        console.log(
          `[SQLite] Opening package database: ${pkg.name} at ${pkg.db_path}`,
        );
        const pkgDb = new Database(pkg.db_path, { readonly: true });
        try {
          const pkgId = pkg.package_id;
          const fileIdOffset = (index + 1) * 1000000;

          const pkgPrefix = `workspace:${pkgId}:`;

          // 1. Packages & Dependencies
          if (options.includePackages) {
            const pRows = optionalRows<PackageRow>(pkgDb, "packages");
            if (pRows.length > 0) {
              aggregated.packages!.push(...pRows);
            } else {
              aggregated.packages!.push({
                id: pkg.package_id,
                name: pkg.name,
                version: pkg.version || "0.0.0",
                path: pkg.path,
              });
            }
          }
          if (options.includePackageDependencies) {
            aggregated.package_dependencies!.push(
              ...optionalRows<PackageDependencyRow>(
                pkgDb,
                "package_dependencies",
              ),
            );
          }

          // 2. Files
          if (options.includeFiles) {
            const fRows = requiredRows<FileRow>(pkgDb, "files");
            for (const f of fRows) {
              aggregated.files.push({
                ...f,
                id: fileIdOffset + f.id,
                package_id: f.package_id || pkg.package_id,
              });
            }
          }

          // 3. Scopes
          if (options.includeScopes) {
            const sRows = demapRows(pkgDb, requiredRows<ScopeRow>(pkgDb, "scopes"), [
              "id",
              "parent_id",
              "parent_ref",
              "entity_id",
            ]);
            aggregated.scopes.push(
              ...sRows.map((s) => ({
                ...s,
                id: `${pkgPrefix}${s.id}`,
                file_id: fileIdOffset + s.file_id,
                parent_id: s.parent_id ? `${pkgPrefix}${s.parent_id}` : null,
                entity_id: s.entity_id ? `${pkgPrefix}${s.entity_id}` : null,
              })),
            );
          }

          // 4. Entities
          if (options.includeEntities) {
            const eRows = demapRows(pkgDb, requiredRows<EntityRow>(pkgDb, "entities"), [
              "id",
              "scope_id",
              "data_json",
            ]);
            aggregated.entities.push(
              ...eRows.map((e) => ({
                ...e,
                id: `${pkgPrefix}${e.id}`,
                scope_id: `${pkgPrefix}${e.scope_id}`,
              })),
            );
          }

          // 5. Symbols
          if (options.includeSymbols) {
            const symRows = demapRows(pkgDb, requiredRows<SymbolRow>(pkgDb, "symbols"), [
              "id",
              "entity_id",
              "scope_id",
            ]);
            aggregated.symbols.push(
              ...symRows.map((s) => ({
                ...s,
                id: `${pkgPrefix}${s.id}`,
                entity_id: `${pkgPrefix}${s.entity_id}`,
                scope_id: `${pkgPrefix}${s.scope_id}`,
              })),
            );
          }

          // 6. Renders
          if (options.includeRenders) {
            const rRows = demapRows(pkgDb, requiredRows<RenderRow>(pkgDb, "renders"), [
              "id",
              "parent_entity_id",
              "parent_render_id",
              "symbol_id",
            ]);
            aggregated.renders.push(
              ...rRows.map((r) => ({
                ...r,
                id: `${pkgPrefix}${r.id}`,
                file_id: fileIdOffset + r.file_id,
                parent_entity_id: `${pkgPrefix}${r.parent_entity_id}`,
                parent_render_id: r.parent_render_id
                  ? `${pkgPrefix}${r.parent_render_id}`
                  : null,
                symbol_id: r.symbol_id ? `${pkgPrefix}${r.symbol_id}` : null,
              })),
            );
          }

          // 7. Exports
          if (options.includeExports) {
            const expRows = demapRows(pkgDb, requiredRows<ExportRow>(pkgDb, "exports"), [
              "id",
              "scope_id",
              "symbol_id",
              "entity_id",
            ]);
            aggregated.exports.push(
              ...expRows.map((e) => ({
                ...e,
                id: `${pkgPrefix}${e.id}`,
                scope_id: `${pkgPrefix}${e.scope_id}`,
                symbol_id: e.symbol_id ? `${pkgPrefix}${e.symbol_id}` : null,
                entity_id: e.entity_id ? `${pkgPrefix}${e.entity_id}` : null,
              })),
            );
          }

          // 8. Relations
          if (options.includeRelations) {
            const relRows = relationRows(pkgDb);
            aggregated.relations.push(
              ...relRows.map((r) => ({
                ...r,
                from_id: `${pkgPrefix}${r.from_id}`,
                to_id: `${pkgPrefix}${r.to_id}`,
              })),
            );
          }
        } finally {
          pkgDb.close();
        }
      });

      return aggregated;
    }

    // Default: Single project database
    return {
      packages: options.includePackages
        ? optionalRows<PackageRow>(db, "packages")
        : [],
      package_dependencies: options.includePackageDependencies
        ? optionalRows<PackageDependencyRow>(db, "package_dependencies")
        : [],
      files: options.includeFiles ? requiredRows<FileRow>(db, "files") : [],
      entities: options.includeEntities
        ? demapRows(db, requiredRows<EntityRow>(db, "entities"), [
            "id",
            "scope_id",
            "data_json",
          ])
        : [],
      scopes: options.includeScopes
        ? demapRows(db, requiredRows<ScopeRow>(db, "scopes"), [
            "id",
            "parent_id",
            "parent_ref",
            "entity_id",
          ])
        : [],
      symbols: options.includeSymbols
        ? demapRows(db, requiredRows<SymbolRow>(db, "symbols"), [
            "id",
            "entity_id",
            "scope_id",
          ])
        : [],
      renders: options.includeRenders
        ? demapRows(db, requiredRows<RenderRow>(db, "renders"), [
            "id",
            "parent_entity_id",
            "parent_render_id",
            "symbol_id",
          ])
        : [],
      exports: options.includeExports
        ? demapRows(db, requiredRows<ExportRow>(db, "exports"), [
            "id",
            "scope_id",
            "symbol_id",
            "entity_id",
          ])
        : [],
      relations: options.includeRelations
        ? relationRows(db)
        : [],
      uiState: {},
      diff: undefined,
    };
  } finally {
    db.close();
  }
}

import { DatabaseSync, backup } from "node:sqlite";
import { existsSync } from "node:fs";

// Preserve the native catalog's better-sqlite3 calling convention on Bun's SQLite.
export default class CatalogDatabase {
  private connection: DatabaseSync;
  private savepoint = 0;
  open = true;
  constructor(
    readonly name: string,
    options: { readonly?: boolean; fileMustExist?: boolean } = {},
  ) {
    if (options.fileMustExist && !existsSync(name))
      throw new Error("The catalog database is missing.");
    this.connection = new DatabaseSync(name, { readOnly: !!options.readonly });
  }
  get inTransaction() { return this.connection.isTransaction; }
  prepare(sql: string) {
    const statement = this.connection.prepare(sql);
    // The shared repository passes records with extra fields to named queries.
    statement.setAllowUnknownNamedParameters(true);
    return statement;
  }
  exec(sql: string) {
    return this.connection.exec(sql);
  }
  function(...args: Parameters<DatabaseSync["function"]>) {
    return this.connection.function(...args);
  }
  pragma(sql: string, options?: { simple?: boolean }) {
    const rows = this.connection.prepare("PRAGMA " + sql).all();
    return options?.simple ? Object.values(rows[0] ?? {})[0] : rows;
  }
  transaction<T extends unknown[], R>(action: (...args: T) => R) {
    const invoke = (mode: string, args: T) => {
      const nested = this.connection.isTransaction;
      const name = "loom_tx_" + ++this.savepoint;
      this.exec(nested ? "SAVEPOINT " + name : "BEGIN " + mode);
      try {
        const result = action(...args);
        this.exec(nested ? "RELEASE " + name : "COMMIT");
        return result;
      } catch (error) {
        if (this.connection.isTransaction) {
          if (nested) this.exec("ROLLBACK TO " + name + "; RELEASE " + name);
          else this.exec("ROLLBACK");
        }
        throw error;
      }
    };
    return Object.assign((...args: T) => invoke("DEFERRED", args), {
      immediate: (...args: T) => invoke("IMMEDIATE", args),
    });
  }
  backup(destination: string) {
    return backup(this.connection, destination);
  }
  close() {
    this.connection.close();
    this.open = false;
  }
}

export type DbType = 'mysql' | 'mariadb' | 'postgres' | 'mongodb' | 'sqlserver' | 'oracle' | 'redis';

export interface SshConfig {
  enabled: boolean;
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'key';
  privateKeyPath: string;
  /** never persisted in globalState; lives in SecretStorage */
  password?: string;
  passphrase?: string;
}

export interface ConnectionConfig {
  id: string;
  name: string;
  group?: string;
  type: DbType;
  host: string;
  port: number;
  username: string;
  database?: string;
  /** Docker container to connect to: its address is looked up each time, and `port` is the port inside it */
  container?: string;
  socketPath?: string;
  connectTimeout?: number;
  ssl?: boolean;
  /**
   * true: accept a self-signed certificate (not checked). false: the certificate must be valid.
   * undefined: saved by an older version, which never checked it (a warning is shown).
   */
  sslAllowSelfSigned?: boolean;
  /** MongoDB: database that holds the user. Older connections used the Database field. */
  authSource?: string;
  /** set only while tunnelling: the real server name that the certificate must match */
  tlsServerName?: string;
  ssh?: SshConfig;
  /** never persisted in globalState; lives in SecretStorage */
  password?: string;
}

export interface QueryResult {
  columns: string[];
  rows: Record<string, unknown>[];
  affectedRows?: number;
  /** the database in use after the statement, when the statement may have changed it (USE) */
  database?: string;
  durationMs: number;
  sql: string;
  /** a warning the user should see although the statement ran (e.g. a procedure compiled with errors) */
  notice?: string;
}

export interface ColumnInfo {
  name: string;
  type: string;
  nullable: boolean;
  key?: string;
}

export const DEFAULT_PORTS: Record<DbType, number> = {
  mysql: 3306,
  mariadb: 3306,
  postgres: 5432,
  mongodb: 27017,
  sqlserver: 1433,
  oracle: 1521,
  redis: 6379,
};

export const TYPE_LABELS: Record<DbType, string> = {
  mysql: 'MySQL',
  mariadb: 'MariaDB',
  postgres: 'PostgreSQL',
  mongodb: 'MongoDB',
  sqlserver: 'SQL Server',
  oracle: 'Oracle',
  redis: 'Redis',
};

/** Returns why a host value is not acceptable, or undefined. Never repeats the value (it may hold a password). */
export function hostProblem(host: string | undefined): string | undefined {
  const h = host ?? '';
  if (h.includes('://') || h.includes('@') || /\s/.test(h)) {
    return 'Host must be a plain host name or IP address, not a connection string.';
  }
  return undefined;
}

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
  socketPath?: string;
  connectTimeout?: number;
  ssl?: boolean;
  ssh?: SshConfig;
  /** never persisted in globalState; lives in SecretStorage */
  password?: string;
}

export interface QueryResult {
  columns: string[];
  rows: Record<string, unknown>[];
  affectedRows?: number;
  durationMs: number;
  sql: string;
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

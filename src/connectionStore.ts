import * as vscode from 'vscode';
import { ConnectionConfig } from './types';

const KEY = 'dbConnect.connections';
const secretKey = (id: string) => `dbConnect.password.${id}`;
const sshPwKey = (id: string) => `dbConnect.sshPassword.${id}`;
const sshPassKey = (id: string) => `dbConnect.sshPassphrase.${id}`;

/** Persists connection configs in globalState, passwords in SecretStorage. */
export class ConnectionStore {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;

  constructor(private readonly ctx: vscode.ExtensionContext) {}

  list(): ConnectionConfig[] {
    return this.ctx.globalState.get<ConnectionConfig[]>(KEY, []);
  }

  get(id: string): ConnectionConfig | undefined {
    return this.list().find((c) => c.id === id);
  }

  async getWithPassword(id: string): Promise<ConnectionConfig | undefined> {
    const c = this.get(id);
    if (!c) return undefined;
    const password = (await this.ctx.secrets.get(secretKey(id))) ?? '';
    const out: ConnectionConfig = { ...c, password };
    if (c.ssh) {
      out.ssh = {
        ...c.ssh,
        password: (await this.ctx.secrets.get(sshPwKey(id))) ?? '',
        passphrase: (await this.ctx.secrets.get(sshPassKey(id))) ?? '',
      };
    }
    return out;
  }

  async save(config: ConnectionConfig): Promise<void> {
    const { password, ssh, ...base } = config;
    const rest: ConnectionConfig = {
      ...base,
      ssh: ssh && { ...ssh, password: undefined, passphrase: undefined },
    };
    const list = this.list().filter((c) => c.id !== config.id);
    const idx = this.list().findIndex((c) => c.id === config.id);
    if (idx >= 0) list.splice(idx, 0, rest);
    else list.push(rest);
    await this.ctx.globalState.update(KEY, list);
    if (password !== undefined) {
      await this.ctx.secrets.store(secretKey(config.id), password);
    }
    if (ssh?.password !== undefined) await this.ctx.secrets.store(sshPwKey(config.id), ssh.password);
    if (ssh?.passphrase !== undefined) await this.ctx.secrets.store(sshPassKey(config.id), ssh.passphrase);
    this.emitter.fire();
  }

  async remove(id: string): Promise<void> {
    await this.ctx.globalState.update(
      KEY,
      this.list().filter((c) => c.id !== id),
    );
    await this.ctx.secrets.delete(secretKey(id));
    await this.ctx.secrets.delete(sshPwKey(id));
    await this.ctx.secrets.delete(sshPassKey(id));
    this.emitter.fire();
  }
}

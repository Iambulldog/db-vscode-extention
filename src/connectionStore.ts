import * as vscode from 'vscode';
import { ConnectionConfig } from './types';

const KEY = 'dbConnect.connections';
const FOLDERS = 'dbConnect.folders';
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

  /** Folder names: those made by hand, also when empty, and those that connections name. */
  folders(): string[] {
    const used = this.list().map((c) => c.group).filter((g): g is string => !!g);
    return [...new Set([...this.ctx.globalState.get<string[]>(FOLDERS, []), ...used])].sort((a, b) => a.localeCompare(b));
  }

  async addFolder(name: string): Promise<void> {
    await this.ctx.globalState.update(FOLDERS, [...new Set([...this.folders(), name])]);
    this.emitter.fire();
  }

  /** Put a connection into a folder (undefined: none), before another connection or at the end. Passwords are not touched. */
  async move(id: string, group: string | undefined, before?: string): Promise<void> {
    const cfg = this.get(id);
    if (!cfg || before === id) return;
    const list = this.list().filter((c) => c.id !== id);
    const at = before ? list.findIndex((c) => c.id === before) : -1;
    list.splice(at < 0 ? list.length : at, 0, { ...cfg, group });
    // the folder it leaves stays, even when it is empty now
    await this.ctx.globalState.update(FOLDERS, this.folders());
    await this.ctx.globalState.update(KEY, list);
    this.emitter.fire();
  }

  /** Rename a folder, or remove it when `to` is undefined; its connections are kept. */
  async changeFolder(from: string, to: string | undefined): Promise<void> {
    const folders = this.folders().filter((f) => f !== from);
    await this.ctx.globalState.update(FOLDERS, to ? [...new Set([...folders, to])] : folders);
    await this.ctx.globalState.update(KEY, this.list().map((c) => (c.group === from ? { ...c, group: to } : c)));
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

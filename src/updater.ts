import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

const REPO = 'Iambulldog/db-vscode-extention';

function newer(a: string, b: string): boolean {
  const pa = a.split('.').map((x) => parseInt(x, 10) || 0);
  const pb = b.split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
  }
  return false;
}

/** Checks GitHub Releases for a newer .vsix; offers one-click install. */
export async function checkForUpdates(ctx: vscode.ExtensionContext, manual: boolean) {
  const current: string = ctx.extension.packageJSON.version;
  try {
    const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'db-connect-vscode' },
    });
    if (!res.ok) throw new Error(`GitHub responded ${res.status}`);
    const rel = (await res.json()) as {
      tag_name: string;
      assets: { name: string; browser_download_url: string }[];
    };
    const latest = rel.tag_name.replace(/^v/, '');
    const asset = rel.assets.find((a) => a.name.endsWith('.vsix'));
    if (!asset || !newer(latest, current)) {
      if (manual) vscode.window.showInformationMessage(`DB Connect is up to date (v${current}).`);
      return;
    }
    const pick = await vscode.window.showInformationMessage(
      `DB Connect v${latest} is available (you have v${current}).`,
      'Update now',
      'Later',
    );
    if (pick !== 'Update now') return;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Downloading DB Connect v${latest}…` },
      async () => {
        const dl = await fetch(asset.browser_download_url);
        if (!dl.ok) throw new Error(`Download failed (${dl.status})`);
        const file = path.join(os.tmpdir(), asset.name);
        fs.writeFileSync(file, Buffer.from(await dl.arrayBuffer()));
        await vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(file));
      },
    );
    const r = await vscode.window.showInformationMessage(
      `DB Connect v${latest} installed. Reload to finish.`,
      'Reload Window',
    );
    if (r === 'Reload Window') vscode.commands.executeCommand('workbench.action.reloadWindow');
  } catch (e) {
    if (manual) vscode.window.showErrorMessage(`Update check failed: ${(e as Error).message}`);
  }
}

// src/extension.ts
import * as vscode from 'vscode';
import { exec } from 'child_process';
import * as http from 'http';
import * as https from 'https';
import { URL } from 'url';
import { promisify } from 'util';

const execP = promisify(exec);

function postJson(urlString: string, payload: any): Promise<any> {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const body = JSON.stringify(payload);

    const opts: http.RequestOptions = {
      hostname: url.hostname,
      port: url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname + (url.search || ''),
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      }
    };

    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(opts, (res) => {
      const chunks: any[] = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString();
        try {
          // Ollama streams by default; but if stream=false it returns a final JSON.
          const json = JSON.parse(raw);
          resolve(json);
        } catch (e) {
          // Not JSON? return raw
          resolve(raw);
        }
      });
    });

    req.on('error', (err) => reject(err));
    req.write(body);
    req.end();
  });
}

async function getStagedDiff(workspacePath?: string): Promise<string> {
  try {
    // prefer unified hunks but without context lines can trim length; here standard diff
    const { stdout } = await execP('git diff --staged --no-color', { cwd: workspacePath });
    if (stdout && stdout.trim().length > 0) {
      return stdout;
    }

    // If nothing staged, try unstaged differences for context
    const { stdout: unstaged } = await execP('git diff --no-color', { cwd: workspacePath });
    return unstaged || '';
  } catch (err) {
    // If git is not available or fails, return empty
    return '';
  }
}

export async function activate(context: vscode.ExtensionContext) {
  const disposable = vscode.commands.registerCommand('ratan.copilot.git.generateCommitMessage', async () => {
    const config = vscode.workspace.getConfiguration('ratan');
    const ollamaUrl = config.get<string>('ollama.url', 'http://localhost:11434');
    const model = config.get<string>('ollama.model', 'gemma3');
    const temperature = config.get<number>('ollama.temperature', 0.2);

    const workspaceFolders = vscode.workspace.workspaceFolders;
    const cwd = workspaceFolders?.[0]?.uri.fsPath;

    vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: 'Ratan: Generating commit message...',
      cancellable: false
    }, async () => {
      try {
        const diff = await getStagedDiff(cwd);
        if (!diff || diff.trim().length === 0) {
          vscode.window.showWarningMessage('No staged changes found. Stage changes to generate a commit message.');
          return;
        }

        // Build prompt
        const prompt = `You are an expert commit message writer. Given the git diff below, produce a concise, conventional-commit-style message.
Return two parts separated by a blank line:
1) A short subject line (<= 72 chars), imperative mood.
2) A short body explaining why the change was made and any important details (wrap at ~72).
Only generate the commit message—no commentary.

Git diff:
\`\`\`
${diff}
\`\`\`
`;

        // Call Ollama /api/generate
        const payload = {
          model,
          prompt,
          stream: false,
          options: {
            temperature
          }
        };

        const apiEndpoint = `${ollamaUrl.replace(/\/+$/, '')}/api/generate`;
        const res = await postJson(apiEndpoint, payload);

        // Ollama's generate endpoint may return structure like { completion: "...", ... } or a 'content' field
        let generated = '';
        if (typeof res === 'string') {
          generated = res;
        } else {
          // try common shapes
          generated = (res?.response || res?.text || res?.result || res?.content || res?.completion || '') as string;
          // fallback: search for first string in object
          if (!generated) {
            const firstStr = JSON.stringify(res);
            generated = firstStr;
          }
        }

        // Rudimentary clean-up: some outputs include JSON wrapping or extra newlines.
        generated = generated.toString().trim();

        // If Git extension is available, set inputBox
        const gitExt = vscode.extensions.getExtension('vscode.git')?.exports;
        if (gitExt && typeof gitExt.getAPI === 'function') {
          try {
            const api = gitExt.getAPI(1);
            const repo = api.repositories && api.repositories[0];
            if (repo && repo.inputBox) {
              repo.inputBox.value = generated;
              vscode.window.showInformationMessage('Generated commit message inserted into Git input box.');
              // copy to clipboard as convenience
              await vscode.env.clipboard.writeText(generated);
              return;
            }
          } catch (e) {
            // fallthrough to inputBox fallback
          }
        }

        // fallback: show InputBox populated and copy to clipboard
        await vscode.env.clipboard.writeText(generated);
        const chosen = await vscode.window.showInputBox({
          value: generated,
          placeHolder: 'Generated commit message (paste into commit box if necessary)',
          prompt: 'Ratan generated commit message (copied to clipboard)'
        });
        if (chosen !== undefined) {
          vscode.window.showInformationMessage('Commit message ready. (Also copied to clipboard.)');
        }
      } catch (err: any) {
        console.error('Ratan generate failed', err);
        vscode.window.showErrorMessage('Ratan: failed to generate commit message. See console for details.');
      }
    });
  });

  context.subscriptions.push(disposable);
}

export function deactivate() {}

// src/extension.ts
import * as vscode from 'vscode';
import { exec } from 'child_process';
import { promises as fs } from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as path from 'path';
import { URL } from 'url';
import { promisify } from 'util';

const execP = promisify(exec);

function extractContentFromSse(raw: string): string {
  const contentParts: string[] = [];

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) {
      continue;
    }

    const data = trimmed.slice(5).trim();
    if (!data || data === '[DONE]') {
      continue;
    }

    try {
      const parsed = JSON.parse(data);
      const directContent = parsed?.choices?.[0]?.delta?.content ?? parsed?.choices?.[0]?.message?.content;
      if (typeof directContent === 'string') {
        contentParts.push(directContent);
      } else if (Array.isArray(directContent)) {
        contentParts.push(
          directContent
            .map((part: any) => (typeof part?.text === 'string' ? part.text : ''))
            .join('')
        );
      }
    } catch (e) {
      // Ignore malformed SSE fragments and keep parsing.
    }
  }

  return contentParts.join('').trim();
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function stripCodeFences(text: string): string {
  return text
    .replace(/^```[a-zA-Z0-9_-]*\n?/, '')
    .replace(/\n?```$/, '')
    .trim();
}

function sanitizeSubjectLine(subject: string): string {
  let cleaned = subject.trim();
  cleaned = cleaned.replace(/^["'`]+|["'`]+$/g, '');
  cleaned = cleaned.replace(/^commit message:\s*/i, '');
  cleaned = cleaned.replace(/\.$/, '');
  cleaned = cleaned.replace(/\s+/g, ' ').trim();

  if (cleaned.length <= 72) {
    return cleaned;
  }

  return `${cleaned.slice(0, 69).trimEnd()}...`;
}

function wrapLine(text: string, width = 72): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (next.length > width && current) {
      lines.push(current);
      current = word;
    } else {
      current = next;
    }
  }

  if (current) {
    lines.push(current);
  }

  return lines;
}

function normalizeBodyLine(line: string): string {
  return line
    .replace(/^[-*]\s*/, '')
    .replace(/^[0-9]+\.\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatCommitMessage(raw: string): string {
  let text = stripCodeFences(normalizeWhitespace(raw));

  if (!text) {
    return text;
  }

  const lines = text.split('\n').map((line) => line.trim());
  const nonEmptyLines = lines.filter(Boolean);
  if (nonEmptyLines.length === 0) {
    return '';
  }

  const subject = sanitizeSubjectLine(nonEmptyLines[0]);

  const bodyCandidates = nonEmptyLines
    .slice(1)
    .map(normalizeBodyLine)
    .filter((line) => line.length > 0 && line.toLowerCase() !== subject.toLowerCase());

  if (bodyCandidates.length === 0) {
    return subject;
  }

  const bodyText = bodyCandidates.join(' ');
  const wrappedBody = wrapLine(bodyText);

  return [subject, ...[''], ...wrappedBody].join('\n').trim();
}

function postJson(urlString: string, payload: any, headers: Record<string, string> = {}): Promise<any> {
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
        'Content-Length': Buffer.byteLength(body),
        ...headers
      }
    };

    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(opts, (res) => {
      const chunks: any[] = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString();
        if ((res.statusCode ?? 500) >= 400) {
          reject(new Error(`HTTP ${res.statusCode}: ${raw}`));
          return;
        }
        try {
          const json = JSON.parse(raw);
          resolve(json);
        } catch (e) {
          const sseContent = extractContentFromSse(raw);
          if (sseContent) {
            resolve({ choices: [{ message: { content: sseContent } }] });
            return;
          }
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

function resolveConfiguredPath(configuredPath: string, workspacePath?: string): string {
  if (configuredPath.startsWith('~/')) {
    const homeDir = process.env.HOME || process.env.USERPROFILE || '';
    return path.join(homeDir, configuredPath.slice(2));
  }

  if (path.isAbsolute(configuredPath)) {
    return configuredPath;
  }

  if (workspacePath) {
    return path.join(workspacePath, configuredPath);
  }

  return configuredPath;
}

async function readApiToken(tokenFilePath: string, workspacePath?: string): Promise<string> {
  const resolvedPath = resolveConfiguredPath(tokenFilePath, workspacePath);
  const rawToken = await fs.readFile(resolvedPath, 'utf8');
  const token = rawToken.trim();

  if (!token) {
    throw new Error(`Token file is empty: ${resolvedPath}`);
  }

  return token;
}

export async function activate(context: vscode.ExtensionContext) {
  const disposable = vscode.commands.registerCommand('ratan.copilot.git.generateCommitMessage', async () => {
    const config = vscode.workspace.getConfiguration('ratan');
    const apiUrl = config.get<string>('api.url', 'http://ai-gateway.internal.sai360.com/openai/v1');
    const tokenFilePath = config.get<string>('api.tokenFilePath', '');
    const model = config.get<string>('api.model', 'gpt-4o-mini');
    const temperature = config.get<number>('api.temperature', 0.2);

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

        if (!tokenFilePath.trim()) {
          vscode.window.showErrorMessage('Set "ratan.api.tokenFilePath" to the APISIX token file before generating a commit message.');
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

        const apiToken = await readApiToken(tokenFilePath, cwd);
        const payload = {
          model,
          temperature,
          stream: false,
          messages: [
            {
              role: 'system',
              content: 'You write concise, conventional-commit-style git commit messages.'
            },
            {
              role: 'user',
              content: prompt
            }
          ]
        };

        const apiEndpoint = `${apiUrl.replace(/\/+$/, '')}/chat/completions`;
        const res = await postJson(apiEndpoint, payload, {
          Authorization: `Bearer ${apiToken}`
        });

        let generated = '';
        if (typeof res === 'string') {
          generated = res;
        } else {
          const messageContent = res?.choices?.[0]?.message?.content;
          if (typeof messageContent === 'string') {
            generated = messageContent;
          } else if (Array.isArray(messageContent)) {
            generated = messageContent
              .map((part: any) => (typeof part?.text === 'string' ? part.text : ''))
              .join('');
          }

          generated = generated || (res?.response || res?.text || res?.result || res?.content || res?.completion || '') as string;
          if (!generated) {
            generated = JSON.stringify(res);
          }
        }

        generated = formatCommitMessage(generated.toString());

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

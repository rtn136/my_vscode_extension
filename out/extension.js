"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.activate = activate;
exports.deactivate = deactivate;
// src/extension.ts
const vscode = __importStar(require("vscode"));
const child_process_1 = require("child_process");
const http = __importStar(require("http"));
const https = __importStar(require("https"));
const url_1 = require("url");
const util_1 = require("util");
const execP = (0, util_1.promisify)(child_process_1.exec);
function postJson(urlString, payload) {
    return new Promise((resolve, reject) => {
        const url = new url_1.URL(urlString);
        const body = JSON.stringify(payload);
        const opts = {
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
            const chunks = [];
            res.on('data', (d) => chunks.push(d));
            res.on('end', () => {
                const raw = Buffer.concat(chunks).toString();
                try {
                    // Ollama streams by default; but if stream=false it returns a final JSON.
                    const json = JSON.parse(raw);
                    resolve(json);
                }
                catch (e) {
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
async function getStagedDiff(workspacePath) {
    try {
        // prefer unified hunks but without context lines can trim length; here standard diff
        const { stdout } = await execP('git diff --staged --no-color', { cwd: workspacePath });
        if (stdout && stdout.trim().length > 0) {
            return stdout;
        }
        // If nothing staged, try unstaged differences for context
        const { stdout: unstaged } = await execP('git diff --no-color', { cwd: workspacePath });
        return unstaged || '';
    }
    catch (err) {
        // If git is not available or fails, return empty
        return '';
    }
}
async function activate(context) {
    const disposable = vscode.commands.registerCommand('ratan.copilot.git.generateCommitMessage', async () => {
        const config = vscode.workspace.getConfiguration('ratan');
        const ollamaUrl = config.get('ollama.url', 'http://localhost:11434');
        const model = config.get('ollama.model', 'gemma3');
        const temperature = config.get('ollama.temperature', 0.2);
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
                }
                else {
                    // try common shapes
                    generated = (res?.response || res?.text || res?.result || res?.content || res?.completion || '');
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
                    }
                    catch (e) {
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
            }
            catch (err) {
                console.error('Ratan generate failed', err);
                vscode.window.showErrorMessage('Ratan: failed to generate commit message. See console for details.');
            }
        });
    });
    context.subscriptions.push(disposable);
}
function deactivate() { }
//# sourceMappingURL=extension.js.map
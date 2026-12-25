import path from "node:path";

import * as vscode from "vscode";

import { Discovery, type Runtime } from "./bun/discovery";
import { Runner } from "./bun/runner";
import { BunConfiguration } from "./configuration/bunfig";
import { Formatter, languages, scriptLanguages } from "./formatter/core";
import { FormattingProvider } from "./formatter/provider";
import { Linter } from "./linter/core";
import { fixAllKind, lintSelector, LintService } from "./linter/service";
import { BunLanguageStatus } from "./status";
import { WorkspaceOperations } from "./workspace";

export function activate(context: vscode.ExtensionContext) {
    const output = vscode.window.createOutputChannel("Bun Tools");
    const runner = new Runner(2);
    const discovery = new Discovery(runner);
    const configuration = new BunConfiguration(runner, (file) =>
        vscode.workspace
            .getConfiguration("bunTools", vscode.Uri.file(file))
            .get<string>("globalConfigPath", "~/.config/bun/bunfig.toml"),
    );
    const formatter = new Formatter(runner, configuration);
    const notified = new Map<string, number>();
    const log = (message: string, level: "error" | "warn" | "info" | "debug" = "info") => {
        const levels = ["error", "warn", "info", "debug"];
        const setting = vscode.workspace
            .getConfiguration("bunTools")
            .get<string>("output.logLevel", "info");
        if (levels.indexOf(level) <= levels.indexOf(setting)) {
            output.appendLine(`[${level}] ${message}`);
        }
    };
    const reportError = (message: string) => {
        log(message, "error");
        const now = Date.now();
        if ((notified.get(message) ?? 0) <= now) {
            notified.delete(message);
            if (notified.size >= 64) {
                notified.delete(notified.keys().next().value!);
            }
            notified.set(message, now + 60000);
            void vscode.window
                .showWarningMessage(`Bun Tools: ${message}`, "Show Output")
                .then((choice) => {
                    if (choice) {
                        output.show();
                    }
                });
        }
    };
    const linter = new Linter(runner, configuration);
    const lintService = new LintService(discovery, linter, reportError, log, (folder, changed) =>
        operations.invalidate(folder, changed),
    );
    const operations = new WorkspaceOperations(runner, formatter, linter, lintService, log);
    const provider = new FormattingProvider(discovery, formatter, reportError, (message) =>
        log(message, "debug"),
    );
    const selector: vscode.DocumentSelector = Object.keys(languages).flatMap((language) => {
        const entries = [
            { language, scheme: "file" },
            { language, scheme: "untitled" },
        ];
        if (language === "jsonc" || language === "json") {
            entries.push({ language, scheme: "vscode-userdata" });
        }
        return entries;
    });
    const languageStatus = new BunLanguageStatus(discovery, selector, context.extension.id);
    context.subscriptions.push(
        languageStatus,
        output,
        runner,
        provider,
        lintService,
        vscode.languages.registerCodeActionsProvider(lintSelector, lintService, {
            providedCodeActionKinds: [vscode.CodeActionKind.QuickFix, fixAllKind],
        }),
        vscode.commands.registerCommand(
            "bunTools.applyFix",
            (uri: string, snapshotId: number, fix: import("./linter/core").Fix) =>
                lintService.applyFix(uri, snapshotId, fix),
        ),
        vscode.languages.registerDocumentFormattingEditProvider(selector, provider),
        vscode.languages.registerDocumentRangeFormattingEditProvider(
            selector.filter(
                (item) => typeof item === "object" && scriptLanguages.includes(item.language ?? ""),
            ),
            provider,
        ),
        vscode.workspace.onDidChangeTextDocument((event) => {
            if (event.contentChanges.length) {
                provider.cancel(event.document.uri);
            }
        }),
        vscode.workspace.onDidCloseTextDocument((document) => provider.cancel(document.uri)),
        vscode.workspace.onDidChangeConfiguration((event) => {
            if (event.affectsConfiguration("bunTools")) {
                restart();
            }
        }),
        vscode.workspace.onDidChangeWorkspaceFolders(() => restart()),
    );
    let globalWatchers: vscode.Disposable[] = [];
    function watchGlobalConfiguration() {
        for (const watcher of globalWatchers) {
            watcher.dispose();
        }
        globalWatchers = [];
        const folders = vscode.workspace.workspaceFolders?.map((folder) => folder.uri.fsPath) ?? [
            process.cwd(),
        ];
        const paths = new Set(
            folders.map((folder) => configuration.globalFile(folder)).filter(Boolean),
        );
        for (const file of paths) {
            const watcher = vscode.workspace.createFileSystemWatcher(
                new vscode.RelativePattern(path.dirname(file), path.basename(file)),
            );
            globalWatchers.push(
                watcher,
                watcher.onDidChange(() => lintService.refresh()),
                watcher.onDidCreate(() => lintService.refresh()),
                watcher.onDidDelete(() => lintService.refresh()),
            );
        }
    }
    watchGlobalConfiguration();
    context.subscriptions.push(
        new vscode.Disposable(() => {
            for (const watcher of globalWatchers) {
                watcher.dispose();
            }
        }),
    );
    function restart() {
        provider.dispose();
        runner.cancelAll();
        discovery.clear();
        lintService.refresh();
        watchGlobalConfiguration();
        notified.clear();
        void languageStatus.refresh();
        log("Runtime cache cleared. Bun will be discovered on the next request.");
    }
    async function chooseFolder(): Promise<vscode.WorkspaceFolder | undefined> {
        const folders = vscode.workspace.workspaceFolders ?? [];
        if (folders.length === 1) {
            return folders[0];
        }
        if (!folders.length) {
            void vscode.window.showInformationMessage("Bun Tools: Open a workspace folder first.");
            return;
        }
        const selected = await vscode.window.showQuickPick(
            folders.map((folder) => ({
                label: folder.name,
                description: folder.uri.fsPath,
                folder,
            })),
            { placeHolder: "Select the Bun project" },
        );
        return selected?.folder;
    }
    async function runtimeFor(resource?: vscode.Uri): Promise<Runtime> {
        if (!vscode.workspace.isTrusted) {
            throw new Error("Trust the workspace before running Bun.");
        }
        return discovery.get({
            folder: resource
                ? vscode.workspace.getWorkspaceFolder(resource)?.uri.fsPath
                : undefined,
            explicit: vscode.workspace
                .getConfiguration("bunTools", resource)
                .get<string>("bunPath"),
        });
    }
    const command = (name: string, handler: () => unknown) =>
        context.subscriptions.push(
            vscode.commands.registerCommand(`bunTools.${name}`, async () => {
                try {
                    return await handler();
                } catch (error) {
                    reportError(String(error));
                }
            }),
        );
    for (const name of [
        "formatWorkspace",
        "checkFormatting",
        "lintWorkspace",
        "fixWorkspace",
    ] as const) {
        command(name, async () => {
            const folder = await chooseFolder();
            if (!folder) {
                return;
            }
            const lint = name === "lintWorkspace" || name === "fixWorkspace";
            if (
                lint &&
                !vscode.workspace.getConfiguration("bunTools", folder.uri).get("lint.enable", true)
            ) {
                void vscode.window.showInformationMessage(
                    "Bun Tools: Lint is disabled in this folder.",
                );
                return;
            }
            const version = lintService.configurationVersion(folder);
            const runtime = await runtimeFor(folder.uri);
            if (version !== lintService.configurationVersion(folder)) {
                throw new Error("Workspace configuration changed. Run the command again.");
            }
            await operations.run(name, folder, runtime);
        });
    }
    command("fixCurrentFile", () => lintService.fixCurrent());
    command("restart", restart);
    command("showOutput", () => output.show());
    command("showRuntimeInfo", async () => {
        const active = vscode.window.activeTextEditor?.document;
        const folder = active
            ? vscode.workspace.getWorkspaceFolder(active.uri)
            : vscode.workspace.workspaceFolders?.length
              ? await chooseFolder()
              : undefined;
        if (!active && vscode.workspace.workspaceFolders?.length && !folder) {
            return;
        }
        const resource = active?.uri ?? folder?.uri;
        const runtime = await runtimeFor(resource);
        const sourceFile =
            active && ["file", "vscode-userdata"].includes(active.uri.scheme)
                ? active.uri.fsPath
                : undefined;
        const cwd = folder?.uri.fsPath ?? (sourceFile ? path.dirname(sourceFile) : process.cwd());
        const info = {
            executable: runtime.path,
            version: runtime.version,
            revision: runtime.revision,
            workspace: folder?.uri.fsPath ?? "(no workspace)",
            documentFormatting: runtime.format,
            selectionFormatting: runtime.format && runtime.range ? scriptLanguages : [],
            languages: Object.keys(languages),
            nativeLintAdvertised: runtime.nativeLintAdvertised,
            diagnostics: runtime.lint,
            fixes: runtime.fixes,
            typeAware: runtime.typeAware,
            lintReason: runtime.lintReason,
            configuration: {
                format: await configuration.resolve(runtime, "fmt", cwd, sourceFile),
                lint: await configuration.resolve(runtime, "lint", cwd, sourceFile),
            },
        };
        output.appendLine(JSON.stringify(info, null, 2));
        output.show(true);
        return info;
    });
    log("Ready. Select Bun Formatter & Linter using Format Document With…");
    // Public testable API; no additional executable commands or engine.
    return { runtimeFor, languageStatus: languageStatus.item };
}

export function deactivate() {
    /* VS Code disposes context subscriptions, including all child processes. */
}

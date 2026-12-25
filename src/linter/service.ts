import path from "node:path";

import * as vscode from "vscode";

import type { Discovery } from "../bun/discovery";
import { fileStamp } from "../configuration/bunfig";
import { documentContext, documentEdits } from "../document";
import { scriptLanguages } from "../formatter/core";
import { type Fix, Linter, type LintFile, lintFile, type Message } from "./core";
import { Scheduler } from "./scheduler";

export const fixAllKind = vscode.CodeActionKind.SourceFixAll.append("bun");

export const lintSelector = scriptLanguages.flatMap((language) => [
    { language, scheme: "file" },
    { language, scheme: "untitled" },
]);

function diagnosticFor(message: Message, document?: vscode.TextDocument) {
    const range = new vscode.Range(
        message.line - 1,
        message.column - 1,
        (message.endLine ?? message.line) - 1,
        (message.endColumn ?? message.column + 1) - 1,
    );
    const diagnostic = new vscode.Diagnostic(
        document ? document.validateRange(range) : range,
        message.message,
        message.severity === 2
            ? vscode.DiagnosticSeverity.Error
            : vscode.DiagnosticSeverity.Warning,
    );
    diagnostic.source = "Bun";
    if (message.ruleId) {
        diagnostic.code = message.ruleId;
    }
    return diagnostic;
}

function openDocuments() {
    return new Map(vscode.workspace.textDocuments.map((doc) => [doc.uri.toString(), doc]));
}

export class LintService implements vscode.CodeActionProvider {
    readonly diagnostics = vscode.languages.createDiagnosticCollection("Bun");
    private scheduler = new Scheduler((error) => this.error("Lint failed: " + String(error)));
    private snapshots = new Map<
        string,
        {
            id: number;
            version: number;
            entries: { diagnostic: vscode.Diagnostic; fix?: Fix; rule: string | null }[];
        }
    >();
    private subscriptions: vscode.Disposable[] = [];
    private nextSnapshotId = 0;
    private refreshSerial = 0;
    private globalVersion = 0;
    private rootVersions = new Map<string, number>();
    private bunfigStamps = new Map<string, string>();
    private disposed = false;
    constructor(
        private discovery: Discovery,
        private linter: Linter,
        private error: (message: string) => void,
        private info: (message: string) => void,
        private invalidated?: (folder?: vscode.WorkspaceFolder, changed?: vscode.Uri) => void,
    ) {
        this.subscriptions.push(
            vscode.workspace.onDidOpenTextDocument((document) => this.schedule(document, "open")),
            vscode.workspace.onDidChangeTextDocument((event) => {
                if (event.contentChanges.length) {
                    this.schedule(event.document, "change");
                }
            }),
            vscode.workspace.onDidSaveTextDocument((document) => this.schedule(document, "save")),
            vscode.workspace.onDidCloseTextDocument((document) => {
                this.scheduler.cancel(document.uri.toString());
                this.diagnostics.delete(document.uri);
                this.snapshots.delete(document.uri.toString());
            }),
            vscode.workspace.onWillSaveTextDocument((event) => {
                const config = vscode.workspace.getConfiguration("bunTools", event.document.uri);
                if (
                    config.get("lint.enable", true) &&
                    config.get("lint.fixOnSave", false) &&
                    this.supported(event.document)
                ) {
                    event.waitUntil(this.saveEdits(event.document));
                }
            }),
        );
        // Configuration is read by each Bun process. Watch known config names, not source trees.
        const watcher = vscode.workspace.createFileSystemWatcher(
            "**/{bunfig.toml,.editorconfig,.prettierrc*,.prettierignore,.eslintignore,.oxfmtrc*,.oxlintrc*,eslint.config.*,.eslintrc*,tsconfig*.json,package.json,.gitignore}",
        );
        const changed = (uri: vscode.Uri) => {
            void this.configurationChanged(uri);
        };
        this.subscriptions.push(
            watcher,
            watcher.onDidChange(changed),
            watcher.onDidCreate(changed),
            watcher.onDidDelete(changed),
        );
        for (const document of vscode.workspace.textDocuments) {
            this.schedule(document, "open");
        }
    }
    private supported(document: vscode.TextDocument): boolean {
        return (
            vscode.workspace.isTrusted &&
            scriptLanguages.includes(document.languageId) &&
            ["file", "untitled"].includes(document.uri.scheme)
        );
    }
    private config(document: vscode.TextDocument) {
        return vscode.workspace.getConfiguration("bunTools", document.uri);
    }
    // VS Code shares a 1.5 second budget across all will-save participants.
    async saveEdits(document: vscode.TextDocument) {
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const limit = new Promise<vscode.TextEdit[]>((resolve) => {
            timer = setTimeout(() => {
                controller.abort();
                resolve([]);
                this.info("Bun fixes skipped because the save deadline expired.");
            }, 1000);
        });
        try {
            return await Promise.race([this.fixedEdits(document, undefined, controller), limit]);
        } finally {
            clearTimeout(timer);
        }
    }
    private async diagnosticsFor(document: vscode.TextDocument, signal: AbortSignal) {
        const { runtime, cwd, file } = await documentContext(document, this.discovery);
        if (signal.aborted || !runtime.lint) {
            return [];
        }
        const reports = await this.linter.run(runtime, cwd, [file], {
            input: document.getText(),
            typeAware: this.config(document).get("lint.typeAware", false),
            signal,
        });
        return (
            reports.find((entry) => path.resolve(entry.filePath) === path.resolve(file))
                ?.messages ?? []
        );
    }
    schedule(document: vscode.TextDocument, trigger: "open" | "change" | "save") {
        const key = document.uri.toString();
        this.scheduler.cancel(key);
        const config = this.config(document);
        const run = config.get<string>("lint.run", "onType");
        if (
            trigger === "open" &&
            run !== "onType" &&
            !document.isDirty &&
            this.supported(document) &&
            config.get("lint.enable", true)
        ) {
            return;
        }
        // Clear stale diagnostics immediately, including pending Quick Fix snapshots.
        this.diagnostics.delete(document.uri);
        this.snapshots.delete(key);
        if (!this.supported(document) || !config.get("lint.enable", true)) {
            return;
        }
        if (run === "manual" || (trigger !== "save" && run !== "onType")) {
            return;
        }
        const version = document.version;
        this.scheduler.schedule(
            key,
            trigger === "change" ? config.get<number>("lint.debounce", 400) : 0,
            async (signal) => {
                const messages = await this.diagnosticsFor(document, signal);
                if (!signal.aborted && !document.isClosed && document.version === version) {
                    this.publish(document, messages);
                }
            },
        );
    }
    private publish(document: vscode.TextDocument, messages: Message[]) {
        const entries = messages.map((message) => ({
            diagnostic: diagnosticFor(message, document),
            fix: message.fix,
            rule: message.ruleId,
        }));

        this.snapshots.set(document.uri.toString(), {
            id: ++this.nextSnapshotId,
            version: document.version,
            entries,
        });
        this.diagnostics.set(
            document.uri,
            entries.map((entry) => entry.diagnostic),
        );
    }
    async fixedEdits(
        document: vscode.TextDocument,
        token?: vscode.CancellationToken,
        controller = new AbortController(),
    ): Promise<vscode.TextEdit[]> {
        if (!this.supported(document) || !this.config(document).get("lint.enable", true)) {
            return [];
        }
        const folder = vscode.workspace.getWorkspaceFolder(document.uri);
        const generation = this.configurationVersion(folder);
        const version = document.version,
            source = document.getText();
        const subscription = token?.onCancellationRequested(() => controller.abort());
        if (token?.isCancellationRequested) {
            controller.abort();
        }
        try {
            const { runtime, cwd, file } = await documentContext(document, this.discovery);
            controller.signal.throwIfAborted();
            if (!runtime.fixes) {
                throw new Error(runtime.lintReason || "Native lint fixes are unavailable.");
            }
            const reports = await this.linter.run(runtime, cwd, [file], {
                input: source,
                fix: true,
                typeAware: this.config(document).get("lint.typeAware", false),
                signal: controller.signal,
            });
            if (
                controller.signal.aborted ||
                generation !== this.configurationVersion(folder) ||
                document.isClosed ||
                document.version !== version
            ) {
                return [];
            }
            const report = reports.find(
                (entry) => path.resolve(entry.filePath) === path.resolve(file),
            );
            if (report?.output === undefined) {
                return [];
            }
            return documentEdits(document, source, report.output);
        } catch (error) {
            if (!controller.signal.aborted) {
                this.error(`Fix failed: ${String(error)}`);
            }
            return [];
        } finally {
            subscription?.dispose();
        }
    }
    async fixCurrent(document = vscode.window.activeTextEditor?.document) {
        if (!document) {
            return;
        }
        const edits = await this.fixedEdits(document);
        if (!edits.length) {
            return;
        }
        const edit = new vscode.WorkspaceEdit();
        edit.set(document.uri, edits);
        if (!(await vscode.workspace.applyEdit(edit))) {
            throw new Error("VS Code could not apply Bun fixes.");
        }
    }
    async applyFix(uri: string, snapshotId: number, fix: Fix) {
        const document = vscode.workspace.textDocuments.find(
            (entry) => entry.uri.toString() === uri,
        );
        const snapshot = this.snapshots.get(uri);
        if (
            !document ||
            !this.supported(document) ||
            !this.config(document).get("lint.enable", true) ||
            !snapshot ||
            snapshot.id !== snapshotId ||
            document.version !== snapshot.version ||
            fix.range[1] > document.getText().length
        ) {
            return;
        }
        const edit = new vscode.WorkspaceEdit();
        edit.replace(
            document.uri,
            new vscode.Range(document.positionAt(fix.range[0]), document.positionAt(fix.range[1])),
            fix.text,
        );
        await vscode.workspace.applyEdit(edit);
    }
    async provideCodeActions(
        document: vscode.TextDocument,
        _range: vscode.Range,
        context: vscode.CodeActionContext,
        token: vscode.CancellationToken,
    ): Promise<vscode.CodeAction[]> {
        if (!this.supported(document) || !this.config(document).get("lint.enable", true)) {
            return [];
        }
        if (context.only?.contains(fixAllKind)) {
            const edits = await this.fixedEdits(document, token);
            if (!edits.length) {
                return [];
            }
            const action = new vscode.CodeAction("Fix all Bun problems", fixAllKind);
            action.edit = new vscode.WorkspaceEdit();
            action.edit.set(document.uri, edits);
            return [action];
        }
        const key = document.uri.toString();
        // Closed-file diagnostics have no editor version. Validate fixes against the
        // current buffer on demand instead of retaining source text for every file.
        if (
            !this.snapshots.has(key) &&
            !document.isDirty &&
            this.diagnostics.get(document.uri)?.length &&
            context.diagnostics.some((d) => d.source === "Bun")
        ) {
            const version = document.version;
            const folder = vscode.workspace.getWorkspaceFolder(document.uri);
            const generation = this.configurationVersion(folder);
            const controller = new AbortController();
            const cleanup = token.onCancellationRequested(() => controller.abort());
            try {
                if (token.isCancellationRequested) {
                    return [];
                }
                const messages = await this.diagnosticsFor(document, controller.signal);
                if (
                    controller.signal.aborted ||
                    document.isClosed ||
                    version !== document.version ||
                    generation !== this.configurationVersion(folder)
                ) {
                    return [];
                }
                this.publish(document, messages);
            } catch (error) {
                if (!controller.signal.aborted) {
                    this.error("Quick Fix failed: " + String(error));
                }
                return [];
            } finally {
                cleanup.dispose();
            }
        }
        const snapshot = this.snapshots.get(key);
        if (!snapshot || snapshot.version !== document.version) {
            return [];
        }
        return snapshot.entries
            .filter(
                (entry) =>
                    entry.fix &&
                    context.diagnostics.some(
                        (diagnostic) =>
                            diagnostic.source === "Bun" &&
                            diagnostic.message === entry.diagnostic.message &&
                            diagnostic.range.isEqual(entry.diagnostic.range),
                    ),
            )
            .map((entry) => {
                const action = new vscode.CodeAction(
                    `Bun: Fix ${entry.rule ?? "problem"}`,
                    vscode.CodeActionKind.QuickFix,
                );
                action.diagnostics = [entry.diagnostic];
                action.isPreferred = true;
                action.command = {
                    command: "bunTools.applyFix",
                    title: action.title,
                    arguments: [document.uri.toString(), snapshot.id, entry.fix],
                };
                return action;
            });
    }
    publishWorkspace(
        reports: LintFile[],
        root: vscode.WorkspaceFolder,
        versions: Map<string, number>,
    ) {
        const open = openDocuments();
        for (const report of reports) {
            const uri = vscode.Uri.file(report.filePath);
            if (
                vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() !== root.uri.toString() ||
                !lintFile(report.filePath)
            ) {
                continue;
            }
            const document = open.get(uri.toString());
            if (document) {
                if (!document.isDirty && document.version === versions.get(uri.toString())) {
                    this.publish(document, report.messages);
                }
            } else {
                this.diagnostics.set(
                    uri,
                    report.messages.map((message) => diagnosticFor(message)),
                );
            }
        }
    }
    clearWorkspace(folder: vscode.WorkspaceFolder, versions: ReadonlyMap<string, number>) {
        const open = openDocuments();
        this.diagnostics.forEach((uri) => {
            const key = uri.toString();
            const document = open.get(key);
            if (
                (!document || (!document.isDirty && document.version === versions.get(key))) &&
                vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() === folder.uri.toString()
            ) {
                this.diagnostics.delete(uri);
                this.snapshots.delete(key);
            }
        });
    }
    recheckOpen(folder: vscode.WorkspaceFolder, versions: ReadonlyMap<string, number>) {
        for (const document of vscode.workspace.textDocuments) {
            if (
                !document.isDirty &&
                document.version === versions.get(document.uri.toString()) &&
                vscode.workspace.getWorkspaceFolder(document.uri)?.uri.toString() ===
                    folder.uri.toString()
            ) {
                this.schedule(document, "open");
            }
        }
    }
    configurationVersion(folder?: vscode.WorkspaceFolder): number {
        if (!folder) {
            return this.globalVersion;
        }
        return this.rootVersions.get(folder.uri.toString()) ?? this.globalVersion;
    }
    async configurationChanged(changed: vscode.Uri) {
        // A single Bun config save can emit several events across workspace commands.
        // Bun config stamps are also rechecked immediately before each workspace write.
        const file = changed.fsPath;
        if (changed.scheme === "file" && path.basename(file) === "bunfig.toml") {
            // If stat fails, invalidate conservatively, just as for a deleted config.
            const stamp = await fileStamp(file).catch(() => undefined);
            if (this.disposed || (stamp && this.bunfigStamps.get(file) === stamp)) {
                return;
            }
            this.bunfigStamps.delete(file);
            if (stamp) {
                if (this.bunfigStamps.size >= 64) {
                    this.bunfigStamps.delete(this.bunfigStamps.keys().next().value!);
                }
                this.bunfigStamps.set(file, stamp);
            }
        }
        this.refresh(vscode.workspace.getWorkspaceFolder(changed), changed);
    }
    refresh(folder?: vscode.WorkspaceFolder, changed?: vscode.Uri) {
        this.linter.inspection.clear();
        this.invalidated?.(folder, changed);
        const affected = (uri: vscode.Uri) =>
            !folder ||
            vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() === folder.uri.toString();
        if (folder) {
            this.rootVersions.set(folder.uri.toString(), ++this.refreshSerial);
        } else {
            this.globalVersion = ++this.refreshSerial;
            this.rootVersions.clear();
            this.scheduler.dispose();
        }
        const documents = vscode.workspace.textDocuments.filter((document) =>
            affected(document.uri),
        );
        const open = new Set(documents.map((entry) => entry.uri.toString()));
        let closed = 0;
        this.diagnostics.forEach((uri, diagnostics) => {
            if (!affected(uri)) {
                return;
            }
            if (diagnostics.length && !open.has(uri.toString())) {
                closed++;
            }
            this.diagnostics.delete(uri);
        });
        for (const key of this.snapshots.keys()) {
            if (affected(vscode.Uri.parse(key))) {
                this.snapshots.delete(key);
            }
        }
        for (const document of documents) {
            this.schedule(document, "open");
        }
        if (closed) {
            this.info(
                `Cleared Bun diagnostics for ${closed} closed file(s) in ${folder?.name ?? "all workspaces"}. Run Bun Tools: Lint Workspace to refresh closed files.`,
            );
        }
    }
    dispose() {
        this.disposed = true;
        this.bunfigStamps.clear();
        this.scheduler.dispose();
        this.diagnostics.dispose();
        this.snapshots.clear();
        for (const subscription of this.subscriptions) {
            subscription.dispose();
        }
    }
}

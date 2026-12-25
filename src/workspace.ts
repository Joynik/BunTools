import { readFile, realpath } from "node:fs/promises";
import path from "node:path";

import * as vscode from "vscode";

import type { Runtime } from "./bun/discovery";
import type { Runner } from "./bun/runner";
import { fileStamp } from "./configuration/bunfig";
import { inside, verifyTargets, workspaceGroups, workspaceScope } from "./configuration/workspace";
import { djangoHtml, type Formatter, supportedFile } from "./formatter/core";
import type { Linter } from "./linter/core";
import type { LintService } from "./linter/service";

type Action = "formatWorkspace" | "checkFormatting" | "lintWorkspace" | "fixWorkspace";
const titles: Record<Action, string> = {
    formatWorkspace: "Format Workspace",
    checkFormatting: "Check Formatting",
    lintWorkspace: "Lint Workspace",
    fixWorkspace: "Fix Workspace",
};

class Operation {
    readonly controller = new AbortController();
    readonly signal = this.controller.signal;
    processed = 0;
    readonly formatting = new Map<string, string>();
    startedWrite = false;
    readonly cwd: string;
    constructor(
        readonly folder: vscode.WorkspaceFolder,
        private root: string,
        readonly write: boolean,
        private progress: vscode.Progress<{ message?: string; increment?: number }>,
    ) {
        this.cwd = folder.uri.fsPath;
    }
    owns = (file: string) =>
        vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file))?.uri.toString() ===
        this.folder.uri.toString();
    async dirty(document: vscode.TextDocument) {
        if (!document.isDirty || document.uri.scheme !== "file") {
            return false;
        }
        if (this.owns(document.uri.fsPath)) {
            return true;
        }
        try {
            const resolved = await realpath(document.uri.fsPath);
            return (
                inside(this.root, resolved) &&
                this.owns(path.resolve(this.cwd, path.relative(this.root, resolved)))
            );
        } catch (error) {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") {
                return false;
            }
            throw error;
        }
    }
    async hasDirty() {
        for (const doc of vscode.workspace.textDocuments) {
            if (doc.isDirty && (await this.dirty(doc))) {
                return true;
            }
        }
        return false;
    }
    beforeWrite = async () => {
        this.signal.throwIfAborted();
        if (await this.hasDirty()) {
            throw new Error("Save or close unsaved documents before changing workspace files.");
        }
        this.signal.throwIfAborted();
    };
    advance = (count: number, total?: number) => {
        this.processed += count;
        this.progress.report({
            message: this.processed + (total ? "/" + total : "") + " files",
            increment: total ? (100 * count) / total : undefined,
        });
    };
    cancel(reason: string) {
        this.controller.abort(reason);
    }
}

export class WorkspaceOperations {
    private active?: Operation;
    constructor(
        private runner: Runner,
        private formatter: Formatter,
        private linter: Linter,
        private service: LintService,
        private log: (text: string, level?: "warn" | "debug") => void,
    ) {}
    invalidate(folder?: vscode.WorkspaceFolder, changed?: vscode.Uri) {
        this.formatter.inspection.clear();
        const op = this.active;
        if (!op || (folder && folder.uri.toString() !== op.folder.uri.toString())) {
            return;
        }
        const cancel = () => op.cancel("Workspace configuration changed.");
        // Bun can format package.json or tsconfig.json itself. Ignore its own
        // notification, but cancel if a later edit has a different stamp.
        if (changed && op.formatting.has(changed.fsPath)) {
            const stamp = op.formatting.get(changed.fsPath);
            if (stamp) {
                void fileStamp(changed.fsPath).then((current) => {
                    if (current !== stamp) {
                        cancel();
                    }
                }, cancel);
            }
            return;
        }
        cancel();
    }
    async run(action: Action, folder: vscode.WorkspaceFolder, runtime: Runtime) {
        const write = action === "formatWorkspace" || action === "fixWorkspace";
        const format = action === "formatWorkspace" || action === "checkFormatting";
        const version = this.service.configurationVersion(folder);
        const root = await realpath(folder.uri.fsPath);
        await vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title: "Bun: " + titles[action],
                cancellable: true,
            },
            async (progress, token) => {
                if (this.active) {
                    throw new Error("Another workspace operation is already running.");
                }
                const op = new Operation(folder, root, write, progress);
                this.active = op;
                const cancellation = token.onCancellationRequested(() => op.cancel("Cancelled."));
                const changed = vscode.workspace.onDidChangeTextDocument(({ document }) => {
                    if (write && document.isDirty) {
                        void op.dirty(document).then(
                            (dirty) => {
                                if (dirty) {
                                    op.cancel("An editor has unsaved changes.");
                                }
                            },
                            () => op.cancel("Cannot verify a changed editor."),
                        );
                    }
                });
                try {
                    if (token.isCancellationRequested) {
                        op.cancel("Cancelled.");
                    }
                    if (version !== this.service.configurationVersion(folder)) {
                        op.cancel("Workspace configuration changed.");
                    }
                    op.signal.throwIfAborted();
                    if (write) {
                        await op.beforeWrite();
                    } else if (await op.hasDirty()) {
                        void vscode.window.showInformationMessage(
                            "Bun Tools: Checking saved files. Unsaved changes are excluded.",
                        );
                    }
                    const summary = format
                        ? await this.format(op, runtime)
                        : await this.lint(op, runtime);
                    op.signal.throwIfAborted();
                    this.log(summary);
                    void vscode.window.showInformationMessage("Bun Tools: " + summary);
                } catch (error) {
                    const reason: unknown = op.signal.reason;
                    const message =
                        (op.signal.aborted && typeof reason === "string" ? reason : String(error)) +
                        " Completed " +
                        op.processed +
                        " files." +
                        (op.startedWrite
                            ? " Completed changes remain on disk. The last batch may have partially applied."
                            : "");
                    if (!op.signal.aborted) {
                        throw new Error(message, { cause: error });
                    }
                    this.log(message, "warn");
                    void vscode.window.showInformationMessage("Bun Tools: " + message);
                } finally {
                    cancellation.dispose();
                    changed.dispose();
                    this.active = undefined;
                }
            },
        );
    }
    private async format(op: Operation, runtime: Runtime) {
        if (!runtime.format) {
            throw new Error("This Bun version does not support native formatting.");
        }
        const { cwd, signal, owns } = op;
        const allowed = await workspaceScope(cwd, owns);
        const batches = await workspaceGroups(
            this.runner,
            this.formatter.configuration,
            runtime,
            "fmt",
            cwd,
            supportedFile,
            signal,
            owns,
        );
        let total = 0;
        for (const group of batches) {
            const files: string[] = [];
            for (const file of group.files) {
                signal.throwIfAborted();
                if (/\.html?$/i.test(file) && djangoHtml(file, await readFile(file, "utf8"))) {
                    this.log("Skipped HTML with template markers: " + file, "debug");
                    continue;
                }
                files.push(file);
            }
            group.files = files;
            total += files.length;
        }
        let different = false;
        for (const { config, files, verify } of batches) {
            if (!files.length) {
                continue;
            }
            signal.throwIfAborted();
            await this.formatter.ensureNative(runtime, cwd, files, signal, config);
            const watched = op.write
                ? files.filter((file) =>
                      /^(package\.json|tsconfig.*\.json|eslint\.config\..*|\.(?:prettierrc|eslintrc|oxfmtrc|oxlintrc).*)$/i.test(
                          path.basename(file),
                      ),
                  )
                : [];
            const result = await this.runner.run(
                runtime.path,
                [
                    ...config.prefix,
                    "fmt",
                    "--no-script",
                    ...(op.write ? [] : ["--check"]),
                    ...files,
                ],
                {
                    cwd: config.cwd,
                    signal,
                    timeout: 120000,
                    beforeStart: async () => {
                        await verifyTargets(allowed, files);
                        await verify();
                        if (op.write) {
                            await op.beforeWrite();
                            op.startedWrite = true;
                            for (const file of watched) {
                                op.formatting.set(file, "");
                            }
                        }
                    },
                },
            );
            if (result.code !== 0 && (op.write || result.code !== 1)) {
                throw new Error("Bun formatting failed (" + result.code + ").");
            }
            for (const file of watched) {
                op.formatting.set(file, await fileStamp(file));
            }
            different ||= result.code === 1;
            if (result.stdout) {
                this.log(result.stdout.trim());
            }
            op.advance(files.length, total);
        }
        return op.write
            ? "Formatted " + op.processed + " files."
            : "Checked " +
                  op.processed +
                  " saved files. " +
                  (different ? "Formatting changes are needed." : "Formatting is current.");
    }
    private async lint(op: Operation, runtime: Runtime) {
        const versions = new Map(
            vscode.workspace.textDocuments.map((document) => [
                document.uri.toString(),
                document.version,
            ]),
        );
        const reports = await this.linter.run(runtime, op.cwd, ["."], {
            fix: op.write,
            write: op.write,
            owns: op.owns,
            signal: op.signal,
            beforeWrite: async () => {
                await op.beforeWrite();
                op.startedWrite = true;
            },
            processed: op.advance,
            typeAware: vscode.workspace
                .getConfiguration("bunTools", op.folder.uri)
                .get("lint.typeAware", false),
        });
        op.signal.throwIfAborted();
        this.service.clearWorkspace(op.folder, versions);
        this.service.publishWorkspace(reports, op.folder, versions);
        if (op.write) {
            this.service.recheckOpen(op.folder, versions);
        }
        const count = reports.reduce((sum, report) => sum + report.messages.length, 0);
        return (
            (op.write ? "Fixed " : "Linted ") +
            reports.length +
            " files. " +
            count +
            " remaining problems."
        );
    }
}

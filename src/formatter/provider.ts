import * as vscode from "vscode";

import { Discovery } from "../bun/discovery";
import { documentContext, documentEdits } from "../document";
import { djangoHtml, Formatter, languages } from "./core";

export class FormattingProvider
    implements vscode.DocumentFormattingEditProvider, vscode.DocumentRangeFormattingEditProvider
{
    private pending = new Map<string, AbortController>();
    constructor(
        private readonly discovery: Discovery,
        private readonly formatter: Formatter,
        private readonly error: (message: string) => void,
        private readonly debug: (message: string) => void,
    ) {}

    provideDocumentFormattingEdits(
        document: vscode.TextDocument,
        _options: vscode.FormattingOptions,
        token: vscode.CancellationToken,
    ) {
        return this.provide(document, token);
    }
    provideDocumentRangeFormattingEdits(
        document: vscode.TextDocument,
        range: vscode.Range,
        _options: vscode.FormattingOptions,
        token: vscode.CancellationToken,
    ) {
        return this.provide(document, token, range);
    }
    private async provide(
        document: vscode.TextDocument,
        token: vscode.CancellationToken,
        range?: vscode.Range,
    ): Promise<vscode.TextEdit[]> {
        if (
            !vscode.workspace.isTrusted ||
            !languages[document.languageId] ||
            token.isCancellationRequested
        ) {
            return [];
        }
        const config = vscode.workspace.getConfiguration("bunTools", document.uri);
        if (!config.get("format.enable", true)) {
            return [];
        }
        const source = document.getText(),
            version = document.version;
        if (djangoHtml(document.uri.fsPath, source, document.languageId)) {
            this.debug(`Skipped HTML with template markers: ${document.uri.toString()}`);
            return [];
        }
        const key = document.uri.toString();
        this.pending.get(key)?.abort();
        const controller = new AbortController();
        this.pending.set(key, controller);
        const cancellation = token.onCancellationRequested(() => controller.abort());
        try {
            const { file, cwd, runtime } = await documentContext(document, this.discovery);
            controller.signal.throwIfAborted();
            const output = await this.formatter.format(
                runtime,
                cwd,
                file,
                source,
                controller.signal,
                range
                    ? {
                          start: document.offsetAt(range.start),
                          end: document.offsetAt(range.end),
                      }
                    : undefined,
                document.languageId === "jsonc" ? "jsonc" : undefined,
            );
            if (controller.signal.aborted || document.isClosed || document.version !== version) {
                return [];
            }
            return documentEdits(document, source, output);
        } catch (error) {
            if (!controller.signal.aborted) {
                this.error(`Formatting failed: ${String(error)}`);
            }
            return [];
        } finally {
            cancellation.dispose();
            if (this.pending.get(key) === controller) {
                this.pending.delete(key);
            }
        }
    }
    cancel(uri: vscode.Uri): void {
        this.pending.get(uri.toString())?.abort();
    }
    dispose(): void {
        for (const controller of this.pending.values()) {
            controller.abort();
        }
        this.pending.clear();
    }
}

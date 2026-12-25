import os from "node:os";
import path from "node:path";

import * as vscode from "vscode";

import type { Discovery } from "./bun/discovery";
import { languages, minimalEdit } from "./formatter/core";

export async function documentContext(document: vscode.TextDocument, discovery: Discovery) {
    const folder = vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath;
    const hasPath = document.uri.scheme === "file" || document.uri.scheme === "vscode-userdata";
    const cwd = folder ?? (hasPath ? path.dirname(document.uri.fsPath) : os.homedir());
    const file = hasPath
        ? document.uri.fsPath
        : path.join(cwd, "untitled" + languages[document.languageId]);
    const runtime = await discovery.get({
        folder,
        explicit: vscode.workspace
            .getConfiguration("bunTools", document.uri)
            .get<string>("bunPath"),
    });
    return { file, cwd, runtime };
}

export function documentEdits(document: vscode.TextDocument, source: string, output: string) {
    const edit = minimalEdit(source, output);
    if (!edit) {
        return [];
    }
    const range = new vscode.Range(document.positionAt(edit.start), document.positionAt(edit.end));
    return [vscode.TextEdit.replace(range, edit.text)];
}

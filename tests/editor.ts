import assert from "node:assert/strict";
import { readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

import * as vscode from "vscode";

import { Discovery } from "../src/bun/discovery";
import { Runner } from "../src/bun/runner";
import { Linter } from "../src/linter/core";
import { LintService } from "../src/linter/service";

async function checkSaveDeadline(folder: vscode.WorkspaceFolder) {
    const runner = new Runner();
    const discovery = new Discovery(runner);
    const linter = new Linter(runner);
    const errors: string[] = [];
    const messages: string[] = [];
    const service = new LintService(
        discovery,
        linter,
        (error) => errors.push(error),
        (message) => messages.push(message),
    );
    try {
        const file = path.join(folder.uri.fsPath, "deadline.ts");
        await writeFile(file, "let value=1;console.log(value);");
        await discovery.get({ folder: folder.uri.fsPath, explicit: "" });
        const run = runner.run.bind(runner);
        let automatic = 0;
        let cancelled = false;
        runner.run = (exe, args, options) => {
            if (args.some((arg) => arg.endsWith("deadline.ts")) && args.includes("--stdin")) {
                if (args.includes("--fix-dry-run")) {
                    return new Promise((_, reject) => {
                        options.signal?.addEventListener(
                            "abort",
                            () => {
                                cancelled = true;
                                reject(new Error("cancelled"));
                            },
                            { once: true },
                        );
                    });
                }
                automatic++;
            }
            return run(exe, args, options);
        };
        const doc = await vscode.workspace.openTextDocument(file);
        const result = await service.saveEdits(doc);
        assert.deepEqual(errors, []);
        assert.deepEqual(result, []);
        assert.ok(cancelled);
        assert.ok(messages.some((message) => message.includes("deadline")));
        assert.equal(automatic, 0);
        assert.equal(service.diagnostics.get(doc.uri)?.length ?? 0, 0);
    } finally {
        service.dispose();
        runner.dispose();
    }
}
export async function checkEditor(
    folder: vscode.WorkspaceFolder,
    status: vscode.LanguageStatusItem,
    check: (label: string) => void,
) {
    const root = folder.uri.fsPath;
    const config = vscode.workspace.getConfiguration("bunTools", folder.uri);
    const update = (key: string, value: string | boolean) =>
        config.update(key, value, vscode.ConfigurationTarget.WorkspaceFolder);
    const command = (name: string) => vscode.commands.executeCommand("bunTools." + name);
    await update("lint.run", "onSave");
    await checkSaveDeadline(folder);
    check("onSave skips opening and cancels delayed fix work at the save deadline");
    const source = "let value=1; console.log(value);\n";
    const file = path.join(root, "manual-fix.ts");
    await writeFile(file, source);
    await update("lint.run", "manual");
    await command("lintWorkspace");
    const doc = await vscode.workspace.openTextDocument(file);
    await vscode.window.showTextDocument(doc);
    const actions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
        "vscode.executeCodeActionProvider",
        doc.uri,
        new vscode.Range(0, 0, 0, 12),
        "quickfix",
    );
    const quick = actions.some((action) => action.title === "Bun: Fix prefer-const");
    await update("lint.enable", false);
    await command("lintWorkspace");
    const disabledProblems = vscode.languages
        .getDiagnostics(doc.uri)
        .filter((d) => d.source === "Bun").length;
    await command("fixCurrentFile");
    const disabledText = doc.getText();
    if (doc.isDirty) {
        await doc.save();
    }
    await command("fixWorkspace");
    const disabledDisk = await readFile(file, "utf8");
    await update("lint.enable", true);
    // The watcher sees the formatter's own package.json write while later batches run.
    const manifest = path.join(root, "package.json");
    const watcher = vscode.workspace.createFileSystemWatcher("**/package.json");
    try {
        const changed = new Promise<void>((resolve) =>
            watcher.onDidChange((uri) => {
                if (uri.fsPath === manifest) {
                    resolve();
                }
            }),
        );
        await writeFile(manifest, '{"name":"example"}');
        await changed;
    } finally {
        watcher.dispose();
    }
    const last = path.join(root, "z999.ts");
    for (let i = 0; i < 1000; i++) {
        await writeFile(path.join(root, "z" + i + ".ts"), "export const n=1;");
    }
    await command("formatWorkspace");
    assert.equal(await readFile(last, "utf8"), "export const n = 1\n");
    check("Formatting a manifest does not interrupt later batches");
    const alias = path.join(path.dirname(root), "project alias");
    await symlink(root, alias, "junction");
    const target = path.join(root, "alias-test.ts");
    await writeFile(target, source);
    const other = await vscode.workspace.openTextDocument(path.join(alias, "alias-test.ts"));
    const edit = new vscode.WorkspaceEdit();
    edit.insert(other.uri, new vscode.Position(1, 0), "// pending\n");
    assert.ok(await vscode.workspace.applyEdit(edit));
    assert.ok(other.isDirty);
    await command("fixWorkspace");
    const fixed = await readFile(target, "utf8");
    await command("formatWorkspace");
    const formatted = await readFile(target, "utf8");
    const json = await vscode.workspace.openTextDocument(path.join(root, "package.json"));
    await vscode.window.showTextDocument(json);
    const deadline = Date.now() + 5000;
    while (status.busy && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual(
        {
            quick,
            disabledProblems,
            disabledText,
            disabledDisk,
            fixed,
            formatted,
            jsonLint: status.detail?.includes("Lint: manual"),
        },
        {
            quick: true,
            disabledProblems: 0,
            disabledText: source,
            disabledDisk: source,
            fixed: source,
            formatted: source,
            jsonLint: false,
        },
    );
    check("Manual diagnostics offer Quick Fix on open");
    check("Disabled lint blocks editor and workspace commands");
    check("Workspace writes refuse dirty files opened through a directory alias");
    check("JSON language status does not advertise lint");
}

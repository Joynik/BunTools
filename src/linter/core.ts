import { realpath } from "node:fs/promises";
import path from "node:path";

import type { Runtime } from "../bun/discovery";
import { Runner } from "../bun/runner";
import { BunConfiguration, type ConfigSource } from "../configuration/bunfig";
import { type OwnsFile, workspaceGroups, workspaceScope } from "../configuration/workspace";

export interface Fix {
    range: [number, number];
    text: string;
}
export interface Message {
    ruleId: string | null;
    severity: number;
    message: string;
    line: number;
    column: number;
    endLine?: number;
    endColumn?: number;
    fix?: Fix;
}
export interface LintFile {
    filePath: string;
    messages: Message[];
    output?: string;
}
export function lintFile(file: string): boolean {
    return /\.[cm]?[jt]sx?$/i.test(file);
}
export function parseReport(text: string): LintFile[] {
    const report: unknown = JSON.parse(text);
    if (!Array.isArray(report)) {
        throw new Error("Unknown Bun lint JSON response.");
    }
    const files: LintFile[] = [];
    for (const file of report) {
        if (
            !file ||
            typeof file.filePath !== "string" ||
            !Array.isArray(file.messages) ||
            (file.output !== undefined && typeof file.output !== "string")
        ) {
            throw new Error("Invalid Bun lint file response.");
        }
        // Bun reports an ignored stdin file as a single warning without source coordinates.
        const warning = file.messages[0];
        if (
            file.messages.length === 1 &&
            warning?.ruleId === null &&
            warning.severity === 1 &&
            warning.line === undefined &&
            warning.column === undefined &&
            typeof warning.message === "string" &&
            warning.message.startsWith("File ignored ") &&
            file.output === undefined
        ) {
            continue;
        }
        for (const message of file.messages) {
            if (
                !message ||
                typeof message.message !== "string" ||
                ![1, 2].includes(message.severity) ||
                !Number.isInteger(message.line) ||
                message.line < 1 ||
                !Number.isInteger(message.column) ||
                message.column < 1 ||
                (message.ruleId !== null && typeof message.ruleId !== "string")
            ) {
                throw new Error("Invalid Bun lint diagnostic.");
            }
            if (
                message.endLine !== undefined &&
                (!Number.isInteger(message.endLine) || message.endLine < message.line)
            ) {
                throw new Error("Invalid Bun lint end position.");
            }
            if (
                message.endColumn !== undefined &&
                (!Number.isInteger(message.endColumn) || message.endColumn < 1)
            ) {
                throw new Error("Invalid Bun lint end column.");
            }
            if (
                message.endColumn !== undefined &&
                (message.endLine ?? message.line) === message.line &&
                message.endColumn < message.column
            ) {
                throw new Error("Bun lint range ends before its start.");
            }
            if (
                message.fix &&
                (!Array.isArray(message.fix.range) ||
                    message.fix.range.length !== 2 ||
                    !message.fix.range.every(Number.isInteger) ||
                    message.fix.range[0] < 0 ||
                    message.fix.range[1] < message.fix.range[0] ||
                    typeof message.fix.text !== "string")
            ) {
                throw new Error("Invalid Bun lint fix.");
            }
        }
        files.push(file);
    }
    return files;
}

export class Linter {
    constructor(
        private readonly runner: Runner,
        readonly configuration = new BunConfiguration(runner),
    ) {}
    async ensureNative(
        runtime: Runtime,
        cwd: string,
        files: string[],
        signal?: AbortSignal,
        selection?: ConfigSource,
    ) {
        const config =
            selection ??
            (await this.configuration.resolve(
                runtime,
                "lint",
                cwd,
                files.length === 1 && files[0] !== "." ? files[0] : undefined,
                signal,
            ));
        const result = await this.runner.run(
            runtime.path,
            [...config.prefix, "lint", "--no-script", "--doctor", "--format=json", ...files],
            { cwd: config.cwd, signal },
        );
        if (result.code !== 0) {
            throw new Error("Bun lint configuration inspection failed.");
        }
        const report = JSON.parse(result.stdout);
        if (!report?.files?.by_eslint || !report.rules?.javascript) {
            throw new Error("Unknown Bun lint doctor response.");
        }
        if (
            Object.keys(report.files.by_eslint).length ||
            Object.keys(report.rules.javascript).length
        ) {
            throw new Error(
                "Bun reports external ESLint or JavaScript rule delegation. Bun Tools requires native rules.",
            );
        }
    }
    async run(
        runtime: Runtime,
        cwd: string,
        files: string[],
        options: {
            input?: string;
            fix?: boolean;
            write?: boolean;
            typeAware?: boolean;
            signal?: AbortSignal;
            selection?: ConfigSource;
            owns?: OwnsFile;
        } = {},
    ): Promise<LintFile[]> {
        if (!runtime.lint) {
            throw new Error(runtime.lintReason);
        }
        if (options.fix && !runtime.fixes) {
            throw new Error("This Bun does not support verified dry-run fixes.");
        }
        if (options.input === undefined && !options.selection) {
            const groups = files.includes(".")
                ? await workspaceGroups(
                      this.runner,
                      this.configuration,
                      runtime,
                      "lint",
                      cwd,
                      lintFile,
                      options.signal,
                      options.owns,
                  )
                : await this.configuration.groups(runtime, "lint", cwd, files, options.signal);
            const reports: LintFile[] = [];
            for (const group of groups) {
                reports.push(
                    ...(await this.run(runtime, cwd, group.files, {
                        ...options,
                        selection: group.config,
                    })),
                );
            }
            return reports;
        }
        const config =
            options.selection ??
            (await this.configuration.resolve(
                runtime,
                "lint",
                cwd,
                files.length === 1 && files[0] !== "." ? files[0] : undefined,
                options.signal,
            ));
        const canonicalRoot = await realpath(cwd);
        let targets = files;
        if (options.input !== undefined) {
            if (files.length !== 1) {
                throw new Error("Stdin lint requires one source path.");
            }
            // Resolve the workspace alias, not the document. Untitled files may not exist yet.
            targets = [path.resolve(canonicalRoot, path.relative(cwd, files[0]))];
        }
        await this.ensureNative(runtime, cwd, targets, options.signal, config);
        const args = [...config.prefix, "lint", "--no-script", "--format=json"];
        if (options.input !== undefined) {
            args.push("--stdin", "--stdin-filename", targets[0]);
        } else {
            args.push(...targets);
        }
        if (options.write && options.input !== undefined) {
            throw new Error("Disk fixes cannot use unsaved stdin.");
        }
        if (options.fix) {
            args.push(options.write ? "--fix" : "--fix-dry-run");
        }
        if (options.typeAware) {
            if (!runtime.typeAware) {
                throw new Error("This Bun does not support type-aware lint.");
            }
            args.push("--type-aware");
        }
        if (options.write) {
            const allowed = await workspaceScope(cwd, options.owns);
            for (const file of files) {
                if (!(await allowed(file))) {
                    throw new Error("Workspace file changed or left the selected folder.");
                }
            }
        }
        const result = await this.runner.run(runtime.path, args, {
            cwd: config.cwd,
            input: options.input,
            signal: options.signal,
            timeout: options.input === undefined ? 120000 : 15000,
        });
        if (result.code !== 0 && result.code !== 1) {
            throw new Error(`Bun lint failed (${result.code}). Check project configuration.`);
        }
        const reports = parseReport(result.stdout);
        // Bun canonicalizes /var to /private/var on macOS; VS Code keeps workspace spelling.
        for (const report of reports) {
            const relative = path.relative(canonicalRoot, path.resolve(cwd, report.filePath));
            if (
                relative !== ".." &&
                !relative.startsWith(`..${path.sep}`) &&
                !path.isAbsolute(relative)
            ) {
                report.filePath = path.resolve(cwd, relative);
            }
        }
        return reports;
    }
}

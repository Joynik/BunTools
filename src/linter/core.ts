import { realpath } from "node:fs/promises";
import path from "node:path";

import type { Runtime } from "../bun/discovery";
import { isList, isRecord } from "../bun/json";
import { Runner } from "../bun/runner";
import { BunConfiguration, type ConfigSource } from "../configuration/bunfig";
import { EditorInspection, nativeOnly } from "../configuration/inspection";
import {
    inside,
    type OwnsFile,
    verifyTargets,
    workspaceGroups,
    workspaceScope,
} from "../configuration/workspace";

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
function positive(value: unknown): value is number {
    return typeof value === "number" && Number.isInteger(value) && value > 0;
}
function parseMessage(value: unknown): Message {
    if (!isRecord(value)) {
        throw new Error("Invalid Bun lint diagnostic.");
    }
    const { message, ruleId, severity, line, column, endLine, endColumn, fix } = value;
    if (
        typeof message !== "string" ||
        (ruleId !== null && typeof ruleId !== "string") ||
        (severity !== 1 && severity !== 2) ||
        !positive(line) ||
        !positive(column)
    ) {
        throw new Error("Invalid Bun lint diagnostic.");
    }
    const entry: Message = { message, ruleId, severity, line, column };
    if (endLine !== undefined) {
        if (!positive(endLine) || endLine < line) {
            throw new Error("Invalid Bun lint end position.");
        }
        entry.endLine = endLine;
    }
    if (endColumn !== undefined) {
        if (!positive(endColumn) || ((endLine ?? line) === line && endColumn < column)) {
            throw new Error("Invalid Bun lint end column.");
        }
        entry.endColumn = endColumn;
    }
    if (fix !== undefined && fix !== null) {
        if (
            !isRecord(fix) ||
            !isList(fix.range) ||
            fix.range.length !== 2 ||
            typeof fix.text !== "string"
        ) {
            throw new Error("Invalid Bun lint fix.");
        }
        const [start, end] = fix.range;
        if (
            typeof start !== "number" ||
            typeof end !== "number" ||
            !Number.isInteger(start) ||
            !Number.isInteger(end) ||
            start < 0 ||
            end < start
        ) {
            throw new Error("Invalid Bun lint fix range.");
        }
        entry.fix = { range: [start, end], text: fix.text };
    }
    return entry;
}

export function parseReport(text: string, keepOutput = false): LintFile[] {
    const report: unknown = JSON.parse(text);
    if (!isList(report)) {
        throw new Error("Unknown Bun lint JSON response.");
    }
    const files: LintFile[] = [];
    for (const file of report) {
        if (
            !isRecord(file) ||
            typeof file.filePath !== "string" ||
            !isList(file.messages) ||
            (file.output !== undefined && typeof file.output !== "string")
        ) {
            throw new Error("Invalid Bun lint file response.");
        }
        const warning = file.messages[0];
        if (
            file.messages.length === 1 &&
            isRecord(warning) &&
            warning.ruleId === null &&
            warning.severity === 1 &&
            warning.line === undefined &&
            warning.column === undefined &&
            typeof warning.message === "string" &&
            warning.message.startsWith("File ignored ") &&
            file.output === undefined
        ) {
            continue;
        }
        // Never retain Bun's full source, suppressed messages or disk fix output.
        const parsed: LintFile = {
            filePath: file.filePath,
            messages: file.messages.map(parseMessage),
        };
        if (keepOutput && file.output !== undefined) {
            parsed.output = file.output;
        }
        files.push(parsed);
    }
    return files;
}

export class Linter {
    readonly inspection: EditorInspection;
    constructor(
        private readonly runner: Runner,
        readonly configuration = new BunConfiguration(runner),
    ) {
        this.inspection = new EditorInspection(runner, "lint");
    }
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
        const report: unknown = JSON.parse(result.stdout);
        if (
            !isRecord(report) ||
            !isRecord(report.files) ||
            !isRecord(report.rules) ||
            !isRecord(report.files.by_eslint) ||
            !isRecord(report.rules.javascript)
        ) {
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
        return (
            nativeOnly(report) &&
            Array.isArray(report.rules.not_run) &&
            !report.rules.not_run.length
        );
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
            beforeWrite?: () => Promise<void>;
            processed?: (count: number) => void;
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
                options.signal?.throwIfAborted();
                await group.verify();
                reports.push(
                    ...(await this.run(runtime, cwd, group.files, {
                        ...options,
                        selection: group.config,
                        beforeWrite: async () => {
                            await group.verify();
                            await options.beforeWrite?.();
                        },
                    })),
                );
                options.processed?.(group.files.length);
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
        const inspect = () => this.ensureNative(runtime, cwd, targets, options.signal, config);
        if (options.input !== undefined) {
            if (
                !(await this.inspection.check(
                    runtime,
                    cwd,
                    files[0],
                    config,
                    inspect,
                    options.signal,
                ))
            ) {
                return [];
            }
        } else {
            await inspect();
        }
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
        const allowed = options.write ? await workspaceScope(cwd, options.owns) : undefined;
        const execute = async (command: string[], write: boolean) => {
            const result = await this.runner.run(runtime.path, command, {
                cwd: config.cwd,
                beforeStart:
                    write && allowed
                        ? async () => {
                              await verifyTargets(allowed, files);
                              await options.beforeWrite?.();
                          }
                        : undefined,
                input: options.input,
                signal: options.signal,
                timeout: options.input === undefined ? 120000 : 15000,
            });
            if (result.code !== 0 && result.code !== 1) {
                throw new Error(
                    "Bun lint failed (" + result.code + "). Check project configuration.",
                );
            }
            return result.stdout;
        };
        // A single file or many diagnostics can overflow even a size-limited batch.
        // Validate the full dry run before allowing Bun to write anything in this batch.
        let reports: LintFile[];
        if (options.write && options.fix) {
            const preview = parseReport(
                await execute(
                    args.map((arg) => (arg === "--fix" ? "--fix-dry-run" : arg)),
                    false,
                ),
                true,
            );
            reports = preview.some((report) => report.output !== undefined)
                ? parseReport(await execute(args, true))
                : preview;
        } else {
            reports = parseReport(
                await execute(args, false),
                options.input !== undefined && options.fix === true,
            );
        }
        // Bun canonicalizes /var to /private/var on macOS; VS Code keeps workspace spelling.
        for (const report of reports) {
            const resolved = path.resolve(config.cwd, report.filePath);
            if (inside(canonicalRoot, resolved)) {
                report.filePath = path.resolve(cwd, path.relative(canonicalRoot, resolved));
            }
        }
        return reports;
    }
}

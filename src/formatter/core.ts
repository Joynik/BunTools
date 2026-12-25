import path from "node:path";

import type { Runtime } from "../bun/discovery";
import { isRecord } from "../bun/json";
import { Runner } from "../bun/runner";
import { BunConfiguration, type ConfigSource, type Executable } from "../configuration/bunfig";
import { EditorInspection, nativeOnly } from "../configuration/inspection";

const scripts = {
    javascript: ".js",
    javascriptreact: ".jsx",
    typescript: ".ts",
    typescriptreact: ".tsx",
};
export const scriptLanguages = Object.keys(scripts);
export const languages: Record<string, string> = {
    ...scripts,
    html: ".html",
    css: ".css",
    scss: ".scss",
    less: ".less",
    vue: ".vue",
    json: ".json",
    jsonc: ".jsonc",
    json5: ".json5",
    graphql: ".graphql",
    yaml: ".yaml",
};
const extensions = new Set([
    ...Object.values(languages),
    ".mjs",
    ".cjs",
    ".mts",
    ".cts",
    ".yml",
    ".gql",
]);
export function supportedFile(file: string): boolean {
    return extensions.has(path.extname(file).toLowerCase());
}
export function djangoHtml(file: string, text: string, language?: string): boolean {
    return (language === "html" || /\.html?$/i.test(file)) && /{%|{{/.test(text);
}

export interface OffsetEdit {
    start: number;
    end: number;
    text: string;
}
/** Trim identical context without splitting a UTF-16 surrogate pair or CRLF. */
export function minimalEdit(before: string, after: string): OffsetEdit | undefined {
    if (before === after) {
        return;
    }
    let start = 0;
    while (start < before.length && start < after.length && before[start] === after[start]) {
        start++;
    }
    const unsafe = (text: string, offset: number) =>
        offset > 0 &&
        offset < text.length &&
        ((text.charCodeAt(offset) >= 0xdc00 && text.charCodeAt(offset) <= 0xdfff) ||
            (text[offset - 1] === "\r" && text[offset] === "\n"));
    if (unsafe(before, start) || unsafe(after, start)) {
        start--;
    }
    let end = before.length,
        afterEnd = after.length;
    while (end > start && afterEnd > start && before[end - 1] === after[afterEnd - 1]) {
        end--;
        afterEnd--;
    }
    if (unsafe(before, end) || unsafe(after, afterEnd)) {
        end++;
        afterEnd++;
    }
    return { start, end, text: after.slice(start, afterEnd) };
}

export class Formatter {
    readonly inspection: EditorInspection;
    constructor(
        private readonly runner: Runner,
        readonly configuration = new BunConfiguration(runner),
    ) {
        this.inspection = new EditorInspection(runner, "fmt");
    }

    async ensureNative(
        runtime: Executable,
        cwd: string,
        files: string[],
        signal?: AbortSignal,
        selection?: ConfigSource,
    ) {
        const config =
            selection ??
            (await this.configuration.resolve(
                runtime,
                "fmt",
                cwd,
                files.length === 1 ? files[0] : undefined,
                signal,
            ));
        const result = await this.runner.run(
            runtime.path,
            [...config.prefix, "fmt", "--no-script", "--doctor", "--format=json", ...files],
            { cwd: config.cwd, signal },
        );
        if (result.code !== 0) {
            throw new Error(
                cliError(result.stderr, "Bun formatter configuration inspection failed."),
            );
        }
        const report: unknown = JSON.parse(result.stdout);
        if (
            !isRecord(report) ||
            !isRecord(report.files) ||
            !isRecord(report.plugins) ||
            !report.files.by_prettier ||
            typeof report.files.by_prettier !== "object" ||
            Array.isArray(report.files.by_prettier) ||
            !Array.isArray(report.plugins.by_prettier) ||
            typeof report.files.left_for_plugins !== "number"
        ) {
            throw new Error("Unknown Bun doctor response.");
        }
        if (
            Object.keys(report.files.by_prettier).length ||
            report.plugins.by_prettier?.length ||
            report.files.left_for_plugins
        ) {
            throw new Error(
                "This configuration delegates formatting to external plugins. Bun Tools requires native Bun formatting.",
            );
        }
        return (
            nativeOnly(report) &&
            Array.isArray(report.plugins.not_installed) &&
            !report.plugins.not_installed.length &&
            Array.isArray(report.plugins.not_supported) &&
            !report.plugins.not_supported.length
        );
    }

    async format(
        runtime: Runtime,
        cwd: string,
        file: string,
        input: string,
        signal?: AbortSignal,
        range?: { start: number; end: number },
        parser?: "jsonc",
    ): Promise<string> {
        if (!runtime.format) {
            throw new Error(
                `Bun ${runtime.version} does not provide the required native formatter flags. Install Bun 1.4.4 or newer.`,
            );
        }
        const config = await this.configuration.resolve(runtime, "fmt", cwd, file, signal);
        if (
            !(await this.inspection.check(
                runtime,
                cwd,
                file,
                config,
                () => this.ensureNative(runtime, cwd, [file], signal, config),
                signal,
            ))
        ) {
            return input;
        }
        const args = [...config.prefix, "fmt", "--no-script", "--stdin-filepath", file];
        if (parser) {
            args.push(`--parser=${parser}`);
        }
        if (range) {
            if (!runtime.range) {
                throw new Error("This Bun does not support selection formatting.");
            }
            args.push(`--range-start=${range.start}`, `--range-end=${range.end}`);
        }
        const result = await this.runner.run(runtime.path, args, {
            cwd: config.cwd,
            input,
            signal,
        });
        if (result.code !== 0) {
            throw new Error(cliError(result.stderr, `Bun formatting failed (${result.code}).`));
        }
        return result.stdout;
    }
}

function cliError(stderr: string, fallback: string): string {
    return (
        stderr
            .split(/\r?\n/)
            .find((line) => /^error:/i.test(line.trim()))
            ?.trim() ?? fallback
    );
}

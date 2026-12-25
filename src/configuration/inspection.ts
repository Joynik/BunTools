import { realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { Runtime } from "../bun/discovery";
import { isRecord } from "../bun/json";
import type { Runner } from "../bun/runner";
import { type ConfigSource, fileStamp, type Tool } from "./bunfig";
import { inside } from "./workspace";

export function nativeOnly(report: Record<string, unknown>) {
    const config = report.config;
    return (
        isRecord(config) &&
        config.kind === "none" &&
        config.path === null &&
        Array.isArray(config.nested) &&
        config.nested.length === 0
    );
}

/** Cache successful built-in inspections only for the same file and unchanged inputs. */
export class EditorInspection {
    private entries = new Map<string, { stamp: string; expires: number; included: boolean }>();
    private generation = 0;
    constructor(
        private runner: Runner,
        private tool: Tool,
    ) {}
    clear() {
        this.generation++;
        this.entries.clear();
    }
    async check(
        runtime: Runtime,
        cwd: string,
        file: string,
        config: ConfigSource,
        inspect: () => Promise<boolean>,
        signal?: AbortSignal,
    ) {
        const generation = this.generation;
        const key = JSON.stringify([runtime.path, runtime.revision, cwd, file, config]);
        const paths = new Set([file, runtime.path]);
        if (config.path) {
            paths.add(config.path);
        }
        const ignores: string[] = [];
        for (let dir = path.dirname(file); inside(cwd, dir); dir = path.dirname(dir)) {
            paths.add(dir);
            for (const name of [
                "bunfig.toml",
                "package.json",
                "node_modules",
                ".gitignore",
                ".eslintignore",
                ".prettierignore",
                ".editorconfig",
            ]) {
                const candidate = path.join(dir, name);
                paths.add(candidate);
                if (name.endsWith("ignore")) {
                    ignores.push(candidate);
                }
            }
            if (dir === cwd || dir === path.dirname(dir)) {
                break;
            }
        }
        const stamps = new Map(
            await Promise.all([...paths].map(async (p) => [p, await fileStamp(p)] as const)),
        );
        signal?.throwIfAborted();
        const stamp = JSON.stringify([...stamps.values()]);
        const cached = this.entries.get(key);
        if (cached && cached.stamp === stamp && cached.expires > Date.now()) {
            return cached.included;
        }
        // Stdin lint bypasses .gitignore. Ask Bun to enumerate candidates using a glob
        // (a literal lint argument also bypasses ignores), then compare the exact path.
        const checkIgnores =
            stamps.get(file) &&
            ignores.some((p) => stamps.get(p)) &&
            (this.tool === "lint" || config.cwd !== cwd);
        const included = !checkIgnores || (await this.listed(runtime, cwd, file, signal));
        if (!included || (await inspect())) {
            if (generation === this.generation && !signal?.aborted) {
                if (this.entries.size >= 256) {
                    this.entries.delete(this.entries.keys().next().value!);
                }
                this.entries.set(key, { stamp, expires: Date.now() + 30000, included });
            }
        }
        return included;
    }
    private async listed(runtime: Runtime, cwd: string, file: string, signal?: AbortSignal) {
        const relative = path.relative(cwd, file);
        // Start the glob at the root. A literal directory prefix would bypass
        // ignore rules on that directory (for example packages/lib/dist/).
        const pattern =
            "./*" +
            relative
                .split(path.sep)
                .join("/")
                .replace(/[*?[\]{}()!+@\\]+/g, "*")
                .replace(/^\*|\*$/g, "") +
            "*";
        const result = await this.runner.run(
            runtime.path,
            [
                "--config=" + os.devNull,
                this.tool,
                "--no-script",
                "--list-files",
                "--no-error-on-unmatched-pattern",
                pattern,
            ],
            { cwd, signal },
        );
        if (result.code !== 0) {
            throw new Error("Cannot check Bun file exclusions.");
        }
        const canonical = path.resolve(await realpath(cwd), relative);
        return result.stdout.split(/\r?\n/).some((name) => {
            const resolved = path.resolve(cwd, name);
            return resolved === file || resolved === canonical;
        });
    }
}

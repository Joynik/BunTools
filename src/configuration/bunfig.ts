import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { Runtime } from "../bun/discovery";
import { Runner } from "../bun/runner";

export type Executable = Pick<Runtime, "path"> & Partial<Pick<Runtime, "revision">>;
export type Tool = "fmt" | "lint";
export interface ConfigSource {
    source: "local" | "global" | "default";
    path?: string;
    cwd: string;
    prefix: string[];
}
export async function fileStamp(file: string) {
    try {
        const info = await stat(file);
        return [info.ino, info.mtimeMs, info.ctimeMs, info.size].join(":");
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
            return "";
        }
        throw error;
    }
}
export class BunConfiguration {
    private parsed = new Map<string, { stamp: string; value: Promise<string[]> }>();
    constructor(
        private runner: Runner,
        private globalPath: (file: string) => string = () => "~/.config/bun/bunfig.toml",
    ) {}

    async sections(
        runtime: Executable,
        file: string,
        observed?: Map<string, string>,
    ): Promise<string[] | undefined> {
        const stamp = await fileStamp(file);
        observed?.set(file, stamp);
        if (!stamp) {
            return;
        }
        const key = JSON.stringify([runtime.path, runtime.revision, file]);
        let cached = this.parsed.get(key);
        if (!cached || cached.stamp !== stamp) {
            const result = (async () => {
                const input = await readFile(file, "utf8");
                // An ambient bunfig.toml can execute preload code even for --eval.
                const cwd = await mkdtemp(path.join(os.tmpdir(), "bun-tools-toml-"));
                try {
                    return await this.runner.run(
                        runtime.path,
                        [
                            "--no-install",
                            "--no-env-file",
                            "-e",
                            "const text = await new Response(Bun.stdin.stream()).text(); console.log(JSON.stringify(Object.keys(Bun.TOML.parse(text))));",
                        ],
                        { cwd, input, timeout: 5000 },
                    );
                } finally {
                    await rm(cwd, { recursive: true, force: true });
                }
            })();
            const value = result.then((parsedResult) => {
                if (parsedResult.code !== 0) {
                    throw new Error(`Cannot parse Bun configuration: ${file}`);
                }
                const keys: unknown = JSON.parse(parsedResult.stdout);
                if (!Array.isArray(keys) || !keys.every((section) => typeof section === "string")) {
                    throw new Error(`Invalid Bun TOML response: ${file}`);
                }
                return keys;
            });
            if (this.parsed.size >= 64) {
                this.parsed.delete(this.parsed.keys().next().value!);
            }
            cached = { stamp, value };
            this.parsed.set(key, cached);
            value.catch(() => {
                if (this.parsed.get(key) === cached) {
                    this.parsed.delete(key);
                }
            });
        }
        return cached.value;
    }
    async groups(
        runtime: Executable,
        tool: Tool,
        cwd: string,
        candidates: string[],
        signal?: AbortSignal,
        sizes?: ReadonlyMap<string, number>,
    ) {
        const groups = new Map<string, { config: ConfigSource; files: string[] }>();
        const directories = new Map<string, ConfigSource>();
        const observed = new Map<string, string>();
        const dependencies = new Map<string, string[]>();
        for (const file of candidates) {
            signal?.throwIfAborted();
            const directory = path.dirname(file);
            let config = directories.get(directory);
            if (!config) {
                const sources = new Map<string, string>();
                config = await this.resolve(runtime, tool, cwd, file, signal, sources);
                directories.set(directory, config);
                dependencies.set(directory, [...sources.keys()]);
                for (const [name, stamp] of sources) {
                    if (observed.has(name) && observed.get(name) !== stamp) {
                        throw new Error("Bun configuration changed during file discovery.");
                    }
                    observed.set(name, stamp);
                }
            }
            const key = JSON.stringify([config.cwd, config.prefix]);
            let group = groups.get(key);
            if (!group) {
                group = { config, files: [] };
                groups.set(key, group);
            }
            group.files.push(file);
        }
        async function verify(files: string[]) {
            const paths = new Set(
                files.flatMap((name) => dependencies.get(path.dirname(name)) ?? []),
            );
            await Promise.all(
                [...paths].map(async (name) => {
                    if ((await fileStamp(name)) !== observed.get(name)) {
                        throw new Error("Bun configuration changed during workspace operation.");
                    }
                }),
            );
        }
        const batches: { config: ConfigSource; files: string[]; verify: () => Promise<void> }[] =
            [];
        for (const group of groups.values()) {
            let files: string[] = [];
            let bytes = 0;
            for (const file of group.files) {
                const size = sizes?.get(file) ?? 0;
                // Allow room for escaped JSON, diagnostics and fixes in the 32 MiB process budget.
                if (
                    !files.length ||
                    files.length >= 30 ||
                    (tool === "lint" && bytes + size > 4 * 1024 * 1024)
                ) {
                    const batch: string[] = [];
                    files = batch;
                    bytes = 0;
                    batches.push({
                        config: group.config,
                        files: batch,
                        verify: () => verify(batch),
                    });
                }
                files.push(file);
                bytes += size;
            }
        }
        return batches;
    }
    globalFile(cwd: string, file?: string): string {
        let global = this.globalPath(file ?? path.join(cwd, "bunfig.toml")).trim();
        if (global === "~") {
            global = os.homedir();
        } else if (/^~[/\\]/.test(global)) {
            global = path.join(os.homedir(), global.slice(2));
        }
        return global ? path.resolve(cwd, global) : "";
    }
    async resolve(
        runtime: Executable,
        tool: Tool,
        cwd: string,
        file?: string,
        signal?: AbortSignal,
        observed?: Map<string, string>,
    ): Promise<ConfigSource> {
        signal?.throwIfAborted();
        let directory = file ? path.dirname(file) : cwd;
        // Respect the workspace boundary for documents within that workspace.
        const relative = path.relative(cwd, directory);
        const boundary =
            relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
                ? path.resolve(cwd)
                : path.parse(directory).root;
        while (true) {
            const local = path.join(directory, "bunfig.toml");
            if ((await this.sections(runtime, local, observed))?.includes(tool)) {
                return { source: "local", path: local, cwd: directory, prefix: [] };
            }
            if (directory === boundary || path.dirname(directory) === directory) {
                break;
            }
            directory = path.dirname(directory);
        }
        const global = this.globalFile(cwd, file);
        if (global) {
            if ((await this.sections(runtime, global, observed))?.includes(tool)) {
                return {
                    source: "global",
                    path: global,
                    cwd,
                    prefix: [`--config=${global}`],
                };
            }
        }
        return { source: "default", cwd, prefix: [] };
    }
}

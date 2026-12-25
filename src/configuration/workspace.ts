import { realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { Runtime } from "../bun/discovery";
import type { Runner } from "../bun/runner";
import type { BunConfiguration, ConfigSource, Tool } from "./bunfig";

export type OwnsFile = (file: string) => boolean;

export function inside(root: string, file: string) {
    const relative = path.relative(root, file);
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export async function workspaceScope(
    cwd: string,
    owns: OwnsFile = () => true,
    sizes?: Map<string, number>,
) {
    const root = await realpath(cwd);
    return async (file: string) => {
        if (!inside(cwd, file) || !owns(file)) {
            return false;
        }
        // Reject links, including aliases into another workspace folder.
        const expected = path.resolve(root, path.relative(cwd, file));
        if (path.relative(expected, await realpath(file)) !== "") {
            return false;
        }
        const info = await stat(file);
        sizes?.set(file, info.size);
        return info.isFile();
    };
}

export async function workspaceGroups(
    runner: Runner,
    configuration: BunConfiguration,
    runtime: Runtime,
    tool: Tool,
    cwd: string,
    supported: OwnsFile,
    signal?: AbortSignal,
    owns?: OwnsFile,
) {
    const sizes = new Map<string, number>();
    const allowed = await workspaceScope(cwd, owns, sizes);
    const root = await realpath(cwd);
    async function list(config: Pick<ConfigSource, "cwd" | "prefix">) {
        const result = await runner.run(
            runtime.path,
            [...config.prefix, tool, "--no-script", "--list-files", "."],
            { cwd: config.cwd, signal, timeout: 120000 },
        );
        if (result.code !== 0) {
            if (
                tool === "lint" &&
                /^error: (?:No files matching the pattern|You are linting .*but all of the files matching)/m.test(
                    result.stderr,
                )
            ) {
                return new Set<string>();
            }
            throw new Error(`Bun could not enumerate ${tool} files.`);
        }
        const paths = new Set<string>();
        for (const name of result.stdout.split(/\r?\n/)) {
            if (!name) {
                continue;
            }
            const file = path.resolve(config.cwd, name);
            paths.add(inside(root, file) ? path.resolve(cwd, path.relative(root, file)) : file);
        }
        return paths;
    }
    // Preserve repository ignore files without applying the root TOML section to child projects.
    const candidates = await list({ cwd, prefix: [`--config=${os.devNull}`] });
    const files: string[] = [];
    const eligible = [...candidates].filter(supported);
    for (let index = 0; index < eligible.length; index += 12) {
        signal?.throwIfAborted();
        const batch = eligible.slice(index, index + 12);
        const permitted = await Promise.all(batch.map(allowed));
        files.push(...batch.filter((_, i) => permitted[i]));
    }
    const batches = await configuration.groups(runtime, tool, cwd, files, signal, sizes);
    const selected = new Map<string, Set<string>>();
    for (const batch of batches) {
        const key = batch.config.path ?? "";
        let paths = selected.get(key);
        if (!paths) {
            paths = batch.config.source === "default" ? candidates : await list(batch.config);
            selected.set(key, paths);
        }
        batch.files = batch.files.filter((file) => paths.has(file));
    }
    return batches.filter((batch) => batch.files.length);
}

export async function verifyTargets(allowed: (file: string) => Promise<boolean>, files: string[]) {
    const valid = await Promise.all(files.map(allowed));
    if (valid.includes(false)) {
        throw new Error("Workspace file changed or left the selected folder.");
    }
}

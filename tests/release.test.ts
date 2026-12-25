import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

test("release preview leaves files unchanged and packaging failure rolls version back", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "bun-release-test-"));
    const script = path.resolve("scripts/release.ts");
    const manifest = JSON.stringify({
        name: "fixture",
        version: "1.2.3",
        scripts: {
            typecheck: 'bun -e "process.exit(0)"',
            test: 'bun -e "process.exit(0)"',
            package: 'bun -e "process.exit(42)"',
        },
    });
    const changelog = "# Changelog\n\n## Unreleased\n\n- Test release.\n";
    const run = async (args: string[]) => {
        const child = Bun.spawn([process.execPath, script, ...args], {
            cwd,
            stdout: "pipe",
            stderr: "pipe",
        });
        const [code, stdout, stderr] = await Promise.all([
            child.exited,
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
        ]);
        return { code, stdout, stderr };
    };
    try {
        await writeFile(path.join(cwd, "package.json"), manifest);
        await writeFile(path.join(cwd, "CHANGELOG.md"), changelog);
        const preview = await run(["--dry-run"]);
        expect(preview.code).toBe(0);
        expect(preview.stdout).toContain("1.2.3 → 1.2.4");
        expect(await readFile(path.join(cwd, "package.json"), "utf8")).toBe(manifest);
        expect((await run([])).code).not.toBe(0);
        expect(await readFile(path.join(cwd, "package.json"), "utf8")).toBe(manifest);
        expect(await readFile(path.join(cwd, "CHANGELOG.md"), "utf8")).toBe(changelog);
        await writeFile(path.join(cwd, "CHANGELOG.md"), "# Changelog\n\n## Unreleased\n");
        expect((await run([])).code).not.toBe(0);
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
});

test("a patch release changes only the version in the formatted manifest", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "bun-release-format-"));
    try {
        const manifest =
            JSON.stringify(
                {
                    name: "fixture",
                    version: "1.2.3",
                    scripts: {
                        typecheck: "bun --version",
                        test: "bun --version",
                        package: "bun --version",
                    },
                },
                null,
                4,
            ) + "\n";
        const file = path.join(cwd, "package.json");
        await writeFile(file, manifest);
        await writeFile(path.join(cwd, "CHANGELOG.md"), "## Unreleased\n\n- Test release.\n");
        const result = Bun.spawnSync([process.execPath, path.resolve("scripts/release.ts")], {
            cwd,
        });
        expect(result.exitCode, result.stderr.toString()).toBe(0);
        expect(await readFile(file, "utf8")).toBe(manifest.replace("1.2.3", "1.2.4"));
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
});

test("VSIX only includes distribution files even with new local files", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "bun-vsix-"));
    try {
        const expected = [
            "CHANGELOG.md",
            "LICENSE",
            "README.md",
            "assets/icon.png",
            "dist/extension.js",
            "package.json",
        ];
        for (const file of [
            ...expected,
            ".vscodeignore",
            ".codegraph/cache/session-key",
            "new.txt",
            "assets/other.png",
            "dist/extra.js",
        ]) {
            const target = path.join(cwd, file);
            await Bun.write(
                target,
                [".vscodeignore", "package.json"].includes(file) ? Bun.file(file) : "fixture",
            );
        }
        const result = Bun.spawnSync(
            ["node", path.resolve("node_modules/@vscode/vsce/vsce"), "ls", "--no-dependencies"],
            { cwd, timeout: 10000 },
        );
        expect(result.exitCode, result.stderr.toString()).toBe(0);
        const files = result.stdout.toString().trim().split(/\r?\n/);
        expect(files).toHaveLength(expected.length);
        expect(new Set(files)).toEqual(new Set(expected));
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
}, 15000);

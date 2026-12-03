// Runs every runtime test, each in its own process; exits non-zero if any fails.
// Run: bun run test   (or: bun tests/run-all.ts [filter])
import { Glob } from "bun";

const root = new URL("..", import.meta.url).pathname;
const filter = process.argv[2];

const files = [
    ...new Glob("tests/*.ts").scanSync({ cwd: root }),
    "tests/peer/run.ts",
    "tests/router/run.ts",
]
    .filter((file) => file !== "tests/run-all.ts")
    .filter((file) => !filter || file.includes(filter))
    .sort();

const results = await Promise.all(
    files.map(async (file) => {
        const started = performance.now();
        const proc = Bun.spawn(["bun", file], { cwd: root, stdout: "pipe", stderr: "pipe" });
        const timeout = setTimeout(() => proc.kill(), 60_000);
        const [stdout, stderr, code] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
            proc.exited,
        ]);
        clearTimeout(timeout);
        return { file, code, output: stdout + stderr, ms: performance.now() - started };
    })
);

const failed = results.filter((result) => result.code !== 0);
for (const { file, code, ms } of results) {
    console.log(`${code === 0 ? "✓" : "✗"} ${file} (${ms.toFixed(0)}ms)`);
}
for (const { file, code, output } of failed) {
    console.log(`\n--- ${file} (exit ${code}) ---\n${output.trimEnd()}`);
}
console.log(`\n${results.length - failed.length}/${results.length} test files passed`);
process.exit(failed.length ? 1 : 0);

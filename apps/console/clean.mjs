import { rmSync } from "node:fs";

// tsc -b does not remove outputs for files deleted from or excluded out of the
// program. Clean both output and build info so every Console build is reproducible.
rmSync(new URL("./dist", import.meta.url), { recursive: true, force: true });
rmSync(new URL("./.tsbuildinfo", import.meta.url), { force: true });

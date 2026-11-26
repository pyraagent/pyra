import { readFileSync } from "node:fs";

// Written by global-setup. Loaded before any module reads its configuration.
Object.assign(process.env, JSON.parse(readFileSync(new URL("./.env.test.json", import.meta.url), "utf8")));

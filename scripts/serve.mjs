#!/usr/bin/env node
// Serves a build of this repository at http://localhost:<port>/ and fetches every other path from the live host, so
// the discovery check can walk the trail through the new root files before they are deployed.
// Usage: node scripts/serve.mjs [dir, default _site] [port, default 4180] [other paths from, default the live host]

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";

const dir = process.argv[2] ?? "_site";
const port = Number(process.argv[3] ?? 4180);
const LIVE = process.argv[4] ?? "https://vehpus.github.io";
const TYPES = { ".txt": "text/plain; charset=utf-8", ".json": "application/json; charset=utf-8" };

createServer(async (request, response) => {
    const path = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
    const file = join(dir, normalize(path).replace(/^(\.\.[/\\])+/, ""));
    try {
        const body = await readFile(file);
        response.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
        response.end(body);
        return;
    } catch {
        // Not part of this build: the live site's file.
    }
    const live = await fetch(LIVE + request.url, { redirect: "manual" });
    const headers = { "content-type": live.headers.get("content-type") ?? "" };
    if (live.headers.get("location")) headers.location = live.headers.get("location").replace(LIVE, `http://localhost:${port}`);
    response.writeHead(live.status, headers);
    response.end(Buffer.from(await live.arrayBuffer()));
}).listen(port, () => console.log(`Serving ${dir} at http://localhost:${port}/, other paths from ${LIVE}`));

#!/usr/bin/env node
// Runs the discovery check (VehpuS/singing-synthesis, at the commit pinned in discovery-check.json) for every site in
// sites.json, with what each site chose: the crawlers it is closed to, and whether it has an Agent Skill.
//
//   node scripts/check-sites.mjs <path to check-discovery.mjs> [--origin http://localhost:4180]

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** The check's options for one site of sites.json. */
export const checkOptions = ({ url, closedTo = [], skill = true }, origin) => ({
    site: url,
    origin,
    closedTo,
    hasSkill: skill,
});

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
    const [script] = process.argv.slice(2);
    const at = process.argv.indexOf("--origin");
    const { checkDiscovery } = await import(pathToFileURL(resolve(script)).href);
    const root = join(dirname(fileURLToPath(import.meta.url)), "..");
    const { sites } = JSON.parse(readFileSync(join(root, "sites.json"), "utf8"));
    for (const site of sites) {
        const failures = await checkDiscovery(checkOptions(site, at >= 0 ? process.argv[at + 1] : undefined));
        if (failures.length) {
            process.exitCode = 1;
            console.error(`The discovery trail for ${site.url} has ${failures.length} break(s):\n- ${failures.join("\n- ")}`);
        } else {
            console.log(`The discovery trail for ${site.url} is whole.`);
        }
    }
}

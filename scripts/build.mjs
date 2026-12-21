#!/usr/bin/env node
// Builds the files that only count at the host's root from the pieces each site publishes under its own path
// (VehpuS/singing-synthesis openspec/changes/agent-access, design Decisions 1, 8, 11, 14):
//
//   robots.txt                            every site's block, joined
//   .well-known/ai-catalog.json, ard.json one nested catalog entry per site (ARD v1.0)
//   .well-known/agent-skills/index.json   every site's skill entry, with its digest checked (discovery schema 0.2.0)
//   llms.txt, agents.md                   link each site's own llms.txt and agents.md, when it has them
//   .well-known/poppy.json                copied from static/
//
// Each site serves its pieces at <site>agent-root/: robots.txt, ai-catalog-entry.json and, if it has a skill,
// agent-skills-entry.json. A site owns its block; this repository only joins them and checks that each keeps to its
// own path. Usage: node scripts/build.mjs [out dir, default _site] [--origin http://localhost:4173]
// With --origin, the sites' pieces are fetched from that origin instead of https://vehpus.github.io (a site's deploy
// gate builds the root files from its new build before uploading it).

import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The Agent Skills discovery index version the root index follows (entries carry type, url and digest). */
const SKILLS_INDEX_SCHEMA = "https://schemas.agentskills.io/discovery/0.2.0/schema.json";

const HOST = "https://vehpus.github.io";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Crawler names in a block, lower case, with `*` for the any-crawler group. */
const crawlersIn = (block) =>
    block
        .split("\n")
        .map((line) => line.match(/^\s*user-agent\s*:\s*(\S+)/i)?.[1]?.toLowerCase())
        .filter(Boolean);

/**
 * Checks a site's robots.txt block: it is wrapped in its begin and end lines, and every rule and sitemap stays under
 * the site's own path. Returns the problems found.
 */
export function checkRobotsBlock(site, block) {
    const problems = [];
    const path = new URL(site.url).pathname;
    const lines = block.trim().split("\n");
    if (lines[0].trim() !== `# begin ${site.name}`) problems.push(`${site.name}: the block should start with "# begin ${site.name}"`);
    if (lines.at(-1).trim() !== `# end ${site.name}`) problems.push(`${site.name}: the block should end with "# end ${site.name}"`);
    for (const line of lines) {
        const rule = line.match(/^\s*(allow|disallow)\s*:\s*(\S*)/i);
        if (rule && rule[2] && !rule[2].startsWith(path)) {
            problems.push(`${site.name}: "${line.trim()}" is outside ${path}`);
        }
        if (rule && !rule[2] && rule[1].toLowerCase() === "disallow") {
            problems.push(`${site.name}: an empty Disallow allows the whole host; give a path under ${path}`);
        }
        const sitemap = line.match(/^\s*sitemap\s*:\s*(\S+)/i);
        if (sitemap && !sitemap[1].startsWith(site.url)) problems.push(`${site.name}: the sitemap ${sitemap[1]} is outside ${site.url}`);
        if (/^\s*(crawl-delay|host)\s*:/i.test(line)) problems.push(`${site.name}: "${line.trim()}" applies to the whole host`);
    }
    return problems;
}

/**
 * A crawler named in one block reads only the groups that name it, not `*` groups (RFC 9309 2.2.1), so it skips the
 * rules another site gave every crawler. Returns a warning for each such case.
 */
export function crawlerWarnings(blocks) {
    const warnings = [];
    for (const [name, block] of blocks) {
        const named = crawlersIn(block).filter((crawler) => crawler !== "*");
        for (const [other, otherBlock] of blocks) {
            if (other === name) continue;
            const otherCrawlers = crawlersIn(otherBlock);
            for (const crawler of named) {
                if (otherCrawlers.includes("*") && !otherCrawlers.includes(crawler)) {
                    warnings.push(
                        `${name} names ${crawler}, so ${crawler} ignores ${other}'s rules for every crawler; ${other} may want a ${crawler} group too`
                    );
                }
            }
        }
    }
    return warnings;
}

const sha256 = (text) => `sha256:${createHash("sha256").update(text).digest("hex")}`;

/** Builds the root files. `fetchImpl` fetches a site's pieces (tests pass one that serves fixtures). */
export async function buildRoot({ sites, fetchImpl = fetch }) {
    const problems = [];
    const notYet = [];
    const blocks = [];
    const catalogEntries = [];
    const skills = [];
    const listed = [];

    const get = async (url, optional = false) => {
        const response = await fetchImpl(url);
        if (response.status === 404 && optional) return undefined;
        if (!response.ok) {
            problems.push(`${url}: expected status 200, got ${response.status}`);
            return undefined;
        }
        return response.text();
    };
    const getJson = async (url, optional) => {
        const text = await get(url, optional);
        if (text === undefined) return undefined;
        try {
            return JSON.parse(text);
        } catch (error) {
            problems.push(`${url}: doesn't parse as JSON (${error.message})`);
            return undefined;
        }
    };

    for (const site of sites) {
        const parts = new URL("agent-root/", site.url).toString();
        // A site that serves none of its pieces yet (not deployed since it started publishing them) is left out with a
        // warning, so it doesn't hold back the other sites; one that serves some of them is a problem.
        const served = await Promise.all(
            ["robots.txt", "ai-catalog-entry.json"].map(async (file) => (await fetchImpl(`${parts}${file}`)).status !== 404)
        );
        if (!served.includes(true)) {
            notYet.push(`${site.name} serves no pieces at ${parts} yet; left out`);
            continue;
        }
        const block = await get(`${parts}robots.txt`);
        if (block !== undefined) {
            problems.push(...checkRobotsBlock(site, block));
            blocks.push([site.name, block.trim()]);
        }

        const entry = await getJson(`${parts}ai-catalog-entry.json`);
        if (entry) {
            if (entry.type !== "application/ai-catalog+json") {
                problems.push(`${site.name}: its catalog entry should have type application/ai-catalog+json`);
            }
            if (typeof entry.url !== "string" || !entry.url.startsWith(site.url)) {
                problems.push(`${site.name}: its catalog entry should point under ${site.url}`);
            }
            catalogEntries.push(entry);
        }

        const skill = await getJson(`${parts}agent-skills-entry.json`, true);
        if (skill) {
            if (typeof skill.url !== "string" || !skill.url.startsWith(site.url)) {
                problems.push(`${site.name}: its skill should be served under ${site.url}`);
            } else {
                const text = await get(skill.url);
                if (text !== undefined && sha256(text) !== skill.digest) {
                    problems.push(`${site.name}: the skill's digest ${skill.digest} doesn't match ${skill.url} (${sha256(text)})`);
                }
            }
            skills.push(skill);
        }

        // The site's own llms.txt and agents.md, when it has them, for the root llms.txt and agents.md (follow-up A.12).
        const llms = await get(`${site.url}llms.txt`, true);
        let title = site.name;
        let summary;
        if (llms !== undefined) {
            const heading = /^# (.+)$/m.exec(llms);
            if (!llms.startsWith("# ") || !heading) {
                problems.push(`${site.name}: its llms.txt should start with a "# " heading`);
            } else {
                title = heading[1].trim();
                summary = /^> (.+)$/m.exec(llms)?.[1].trim();
            }
        }
        const agents = (await fetchImpl(`${site.url}agents.md`)).ok;
        listed.push({ site, title, summary, llms: llms !== undefined, agents, catalog: entry?.url });
    }

    const robots = [
        "# robots.txt for vehpus.github.io. Each site's rules sit between its begin and end lines; the site publishes",
        "# them at <site>/agent-root/robots.txt and this file is rebuilt from them. Paths outside every block are allowed.",
        "",
        ...blocks.map(([, block]) => `${block}\n`),
    ].join("\n");
    const catalog = `${JSON.stringify({ specVersion: "1.0", entries: catalogEntries }, null, 4)}\n`;

    const llmsTxt = [
        "# vehpus.github.io",
        "",
        "> Projects that VehpuS publishes on GitHub Pages under vehpus.github.io. Each site has its own path, its own",
        "> llms.txt and its own agent catalog; this file links them.",
        "",
        "## Sites",
        "",
        ...listed.map(({ site, title, summary, llms, catalog }) => {
            const link = llms ? `${site.url}llms.txt` : (catalog ?? site.url);
            return `- [${title}](${link})${summary ? `: ${summary}` : ""}`;
        }),
        "",
        "## For agents",
        "",
        `- [AI catalog](${HOST}/.well-known/ai-catalog.json): every site's agent catalog, nested (the same file is at /.well-known/ard.json).`,
        `- [Agent Skills index](${HOST}/.well-known/agent-skills/index.json): the skills the sites publish, with digests.`,
        `- [For agents](${HOST}/agents.md): where each site explains how an agent can use it.`,
        "",
    ].join("\n");
    const agentsMd = [
        "# For agents on vehpus.github.io",
        "",
        "Each site on this host explains for itself how an AI agent can use it. Start from the site's own page:",
        "",
        ...listed.map(({ site, title, agents, llms }) =>
            `- [${title}](${agents ? `${site.url}agents.md` : llms ? `${site.url}llms.txt` : site.url})`
        ),
        "",
        `The host's catalogs list every site's resources: [${HOST}/.well-known/ai-catalog.json](${HOST}/.well-known/ai-catalog.json).`,
        "",
    ].join("\n");

    return {
        problems,
        warnings: [...notYet, ...crawlerWarnings(blocks)],
        files: {
            "robots.txt": robots,
            ".well-known/ai-catalog.json": catalog,
            ".well-known/ard.json": catalog,
            "llms.txt": llmsTxt,
            "agents.md": agentsMd,
            ".well-known/agent-skills/index.json": `${JSON.stringify({ $schema: SKILLS_INDEX_SCHEMA, skills }, null, 4)}\n`,
        },
    };
}

/** A fetch that fetches `https://vehpus.github.io/…` from `origin` instead. */
export const fetchVia = (origin, fetchImpl = fetch) => (url, init) =>
    fetchImpl(origin && url.startsWith(HOST) ? origin + url.slice(HOST.length) : url, init);

if (import.meta.url === `file://${process.argv[1]}`) {
    const args = process.argv.slice(2);
    const at = args.indexOf("--origin");
    const origin = at >= 0 ? args.splice(at, 2)[1] : undefined;
    const out = resolve(args[0] ?? "_site");
    const { sites } = JSON.parse(readFileSync(join(ROOT, "sites.json"), "utf8"));
    const { problems, warnings, files } = await buildRoot({ sites, fetchImpl: fetchVia(origin) });
    for (const warning of warnings) console.warn(`::warning::${warning}`);
    if (problems.length) {
        console.error(`Not built: ${problems.length} problem(s):\n- ${problems.join("\n- ")}`);
        process.exit(1);
    }
    mkdirSync(out, { recursive: true });
    cpSync(join(ROOT, "static"), out, { recursive: true });
    for (const [file, text] of Object.entries(files)) {
        mkdirSync(dirname(join(out, file)), { recursive: true });
        writeFileSync(join(out, file), text);
    }
    console.log(`Built ${Object.keys(files).length} files for ${sites.length} site(s) into ${out}.`);
}

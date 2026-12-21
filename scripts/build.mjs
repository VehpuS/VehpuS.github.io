#!/usr/bin/env node
// Builds the files that only count at the host's root from the pieces each site publishes under its own path
// (VehpuS/singing-synthesis openspec/changes/agent-access, design Decisions 1, 8, 11, 14):
//
//   robots.txt                            every site's block, joined
//   .well-known/ai-catalog.json, ard.json one nested catalog entry per site (ARD v1.0)
//   .well-known/agent-skills/index.json   every site's skill entry, with its digest checked (discovery schema 0.2.0)
//   index.html, index.md                  the host's homepage: each site, where agents start, and who runs it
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
/** Who runs the host, as the root catalogs name it (ARD's optional `host`) and the homepage's JSON-LD publishes it. */
const OWNER = { name: "VehpuS", profile: "https://github.com/VehpuS", image: "https://github.com/VehpuS.png" };
/** The GitHub profile README the homepage reuses, so the two stay in sync (the user's ask of Dec 21). */
export const PROFILE_README = "https://raw.githubusercontent.com/VehpuS/VehpuS/master/README.md";
const MARKDOWN_API = "https://api.github.com/markdown";
const HOST_ENTRY = { displayName: OWNER.name, documentationUrl: `${HOST}/` };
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
        listed.push({ site, title, summary, llms: llms !== undefined, agents, catalog: entry?.url, skill: skill?.url });
    }

    const robots = [
        "# robots.txt for vehpus.github.io. Each site's rules sit between its begin and end lines; the site publishes",
        "# them at <site>/agent-root/robots.txt and this file is rebuilt from them. Paths outside every block are allowed.",
        "",
        ...blocks.map(([, block]) => `${block}\n`),
    ].join("\n");
    const catalog = `${JSON.stringify({ specVersion: "1.0", host: HOST_ENTRY, entries: catalogEntries }, null, 4)}\n`;

    const profile = await fetchProfile(fetchImpl);
    if (!profile) notYet.push(`the GitHub profile README (${PROFILE_README}) couldn't be read or rendered; the homepage leaves it out`);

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
            "index.html": homepageHtml(listed, profile),
            "index.md": homepageMarkdown(listed, profile),
            "llms.txt": llmsTxt,
            "agents.md": agentsMd,
            ".well-known/agent-skills/index.json": `${JSON.stringify({ $schema: SKILLS_INDEX_SCHEMA, skills }, null, 4)}\n`,
        },
    };
}

/**
 * The GitHub profile README, for the homepage: its markdown without HTML comments and without its first heading (the
 * person's name, which becomes the page's H1), that markdown rendered by GitHub's own renderer, and the name. Undefined
 * when GitHub doesn't answer, so a build never fails on it.
 */
async function fetchProfile(fetchImpl) {
    try {
        const response = await fetchImpl(PROFILE_README);
        if (!response.ok) return undefined;
        const readme = (await response.text()).replace(/<!--[\s\S]*?-->/g, "").trim();
        const heading = /^#{1,6} +(.+)$/m.exec(readme);
        const name = heading?.[1].replace(/^[^\p{L}\p{N}]+/u, "").trim() || undefined;
        const markdown = `${(heading ? readme.replace(heading[0], "") : readme).trim()}\n`;
        const headers = { "Content-Type": "application/json", Accept: "application/vnd.github+json" };
        if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
        const rendered = await fetchImpl(MARKDOWN_API, {
            method: "POST",
            headers,
            body: JSON.stringify({ text: markdown, mode: "gfm", context: "VehpuS/VehpuS" }),
        });
        if (!rendered.ok) return undefined;
        return { name, markdown, html: (await rendered.text()).trim() };
    } catch {
        return undefined;
    }
}

const escapeHtml = (text) =>
    String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const INTRO =
    "Projects by VehpuS, published on GitHub Pages. Each one lives under its own path on vehpus.github.io, with its own page, its source code on GitHub and plain-text files that describe it for AI agents.";
const FOR_AGENTS =
    "Every project here can be read without running JavaScript. The host's llms.txt links each project's own llms.txt, agents.md says where each project explains how an agent can use it, and the catalogs at /.well-known/ai-catalog.json and /.well-known/ard.json list every project's resources, including any Agent Skills, which are also indexed at /.well-known/agent-skills/index.json. AI search crawlers and agents acting for a person are welcome; robots.txt keeps each project's rules to its own path.";
const DESCRIPTION = "Projects by VehpuS on GitHub Pages, each with its own page and files for AI agents.";

/** A site's files for agents, as [label, href] pairs, for the homepage. */
const agentLinks = ({ site, llms, agents, skill, catalog }) =>
    [
        llms && ["llms.txt", `${site.url}llms.txt`],
        agents && ["agents.md", `${site.url}agents.md`],
        skill && ["Agent Skill", skill],
        catalog && ["catalog", catalog],
    ].filter(Boolean);

/** The host's homepage (follow-up A.11): the projects, where agents start, and who runs it. */
export function homepageHtml(listed, profile) {
    const name = profile?.name ?? OWNER.name;
    const jsonLd = {
        "@context": "https://schema.org",
        "@type": "WebSite",
        name: "vehpus.github.io",
        url: `${HOST}/`,
        description: DESCRIPTION,
        inLanguage: "en",
        publisher: {
            "@type": "Person",
            name,
            ...(name !== OWNER.name ? { alternateName: OWNER.name } : {}),
            url: OWNER.profile,
            image: OWNER.image,
            sameAs: [OWNER.profile],
        },
        hasPart: listed.map(({ site, title, summary }) => ({
            "@type": "WebPage",
            name: title,
            url: site.url,
            ...(summary ? { description: summary } : {}),
        })),
    };
    // With the profile, the README already introduces the projects to people, so the page lists only what each site
    // offers agents; without it, a plain list of the projects stands in.
    const agentSites = listed
        .map((entry) => {
            const links = agentLinks(entry).map(([label, href]) => `<a href="${href}">${label}</a>`).join(" · ");
            return `                <li><a href="${entry.site.url}">${escapeHtml(entry.title)}</a>${links ? `: ${links}` : ""}</li>`;
        })
        .join("\n");
    const projects = listed
        .map(({ site, title, summary }) => `                <li><a href="${site.url}">${escapeHtml(title)}</a>${summary ? `: ${escapeHtml(summary)}` : ""}</li>`)
        .join("\n");
    return `<!doctype html>
<html lang="en">
    <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>VehpuS: projects on GitHub Pages</title>
        <meta name="description" content="${escapeHtml(DESCRIPTION)}">
        <link rel="canonical" href="${HOST}/">
        <link rel="alternate" type="text/markdown" href="/index.md">
        <link rel="ai-catalog" href="/.well-known/ai-catalog.json">
        <link rel="ard" href="/.well-known/ard.json">
        <meta property="og:type" content="website">
        <meta property="og:title" content="VehpuS: projects on GitHub Pages">
        <meta property="og:description" content="${escapeHtml(DESCRIPTION)}">
        <meta property="og:url" content="${HOST}/">
        <meta property="og:image" content="${OWNER.image}">
        <script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g, "\\u003c")}</script>
        <style>
            :root { color-scheme: light dark; font-family: system-ui, sans-serif; line-height: 1.6; }
            body { max-width: 40rem; margin: 0 auto; padding: max(1.5rem, env(safe-area-inset-top)) 1.25rem 3rem; }
            a { color: LinkText; }
            li { margin-block: 0.5rem; }
        </style>
    </head>
    <body>
        <main>
            <h1>${escapeHtml(name)}</h1>
${profile ? `            <section aria-labelledby="about">\n                <h2 id="about">About</h2>\n${profile.html}\n                <p><small>From the <a href="${OWNER.profile}">GitHub profile</a>.</small></p>\n            </section>\n` : ""}${profile ? "" : `            <section aria-labelledby="projects">\n                <h2 id="projects">Projects</h2>\n                <p>${escapeHtml(INTRO)}</p>\n                <ul>\n${projects}\n                </ul>\n            </section>\n`}            <section aria-labelledby="for-agents">
                <h2 id="for-agents">For AI agents</h2>
                <p>${escapeHtml(FOR_AGENTS)} Start from <a href="/llms.txt">llms.txt</a> or <a href="/agents.md">agents.md</a>.</p>
                <h3>What each site offers agents</h3>
                <ul>
${agentSites}
                </ul>
            </section>
        </main>
        <footer>
            <p>More on <a href="${OWNER.profile}">GitHub</a>.</p>
        </footer>
    </body>
</html>
`;
}

/** The same homepage in markdown, served at /index.md. */
export function homepageMarkdown(listed, profile) {
    return [
        `# ${profile?.name ?? OWNER.name}`,
        "",
        ...(profile ? ["## About", "", profile.markdown.trim(), ""] : []),
        ...(profile
            ? []
            : [
                  "## Projects",
                  "",
                  INTRO,
                  "",
                  ...listed.map(({ site, title, summary }) => `- [${title}](${site.url})${summary ? `: ${summary}` : ""}`),
                  "",
              ]),
        "## For AI agents",
        "",
        `${FOR_AGENTS} Start from [llms.txt](${HOST}/llms.txt) or [agents.md](${HOST}/agents.md).`,
        "",
        "### What each site offers agents",
        "",
        ...listed.map((entry) => {
            const links = agentLinks(entry).map(([label, href]) => `[${label}](${href})`).join(" · ");
            return `- [${entry.title}](${entry.site.url})${links ? `: ${links}` : ""}`;
        }),
        "",
        `More on [GitHub](${OWNER.profile}).`,
        "",
    ].join("\n");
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

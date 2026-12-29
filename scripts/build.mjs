#!/usr/bin/env node
// Builds the files that only count at the host's root from the pieces each site publishes under its own path
// (VehpuS/singing-synthesis openspec/changes/agent-access, design Decisions 1, 8, 11, 14):
//
//   robots.txt                            every site's block, joined
//   .well-known/ai-catalog.json, ard.json one nested catalog entry per site (ARD v1.0)
//   .well-known/agent-skills/index.json   every site's skill entry, with its digest checked (discovery schema 0.2.0)
//   index.html, index.md                  the host's homepage: each site, where agents start, and who runs it
//   llms.txt, agents.md                   link each site's own llms.txt and agents.md, when it has them
//   contact, privacy, pricing (.html, .md) the host's own short pages
//   <site>.md                             each site's about.md (or llms.txt), at the address agents guess
//   .well-known/poppy.json                copied from static/
//
// A repository without a site can have its Agent Skill served here too: sites.json's "skills" names each one and its
// SKILL.md, which is copied to .well-known/agent-skills/<name>/SKILL.md and listed in the index.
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

/** A SKILL.md's name and description, from its frontmatter; the description may be folded over indented lines (`>-`). */
export function skillFrontmatter(text) {
    const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? "";
    const name = /^name: *(.+)$/m.exec(frontmatter)?.[1].trim();
    const description = /^description: *(?:>-?\n((?:[ \t]+.+(?:\n|$))+)|(.+)$)/m.exec(frontmatter);
    return { name, description: (description?.[1] ?? description?.[2])?.trim().replace(/\s*\n\s*/g, " ") };
}

/**
 * Builds the root files. `fetchImpl` fetches a site's pieces (tests pass one that serves fixtures). `hostedSkills` are
 * the skills of repositories without a site, as { name, source }.
 */
export async function buildRoot({ sites, hostedSkills = [], fetchImpl = fetch }) {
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
        // The site's page in markdown (its about.md, else its llms.txt), served at /<site>.md too, where agents that
        // add ".md" to the site's address look for it.
        const about = await get(`${site.url}about.md`, true);
        listed.push({
            site,
            title,
            summary,
            llms: llms !== undefined,
            agents,
            catalog: entry?.url,
            skill: skill?.url,
            markdown: about ?? llms,
        });
    }

    const skillFiles = {};
    for (const { name, source } of hostedSkills) {
        const text = await get(source, true);
        if (text === undefined) {
            notYet.push(`the skill ${name} isn't at ${source}; left out`);
            continue;
        }
        const found = skillFrontmatter(text);
        if (found.name !== name || !found.description) {
            problems.push(`${source}: its frontmatter should have the name ${name} and a description`);
            continue;
        }
        const path = `.well-known/agent-skills/${name}/SKILL.md`;
        skillFiles[path] = text;
        skills.push({ name, type: "skill-md", description: found.description, url: `${HOST}/${path}`, digest: sha256(text) });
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
        "## This host",
        "",
        `- [Pricing](${HOST}/pricing.md): every project here is free, with no ${accountNotes(listed).length ? "" : "account or "}API key.${accountNotes(listed).map((note) => ` ${note}`).join("")}`,
        `- [Privacy](${HOST}/privacy.md): the host's pages collect nothing.`,
        `- [Contact](${HOST}/contact.md): GitHub, and each project's issues.`,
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
            ...Object.fromEntries(
                Object.entries(hostPages(listed, profile)).flatMap(([path, page]) => [
                    [`${path}.html`, pageHtml({ ...page, path })],
                    [`${path}.md`, `${page.markdown}\n`],
                ])
            ),
            ...Object.fromEntries(
                listed
                    .filter(({ markdown }) => markdown)
                    .map(({ site, markdown }) => [`${new URL(site.url).pathname.replace(/^\/|\/$/g, "")}.md`, markdown])
            ),
            "llms.txt": llmsTxt,
            "agents.md": agentsMd,
            ...skillFiles,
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
        const { markdown, tagline } = tidyProfile(heading ? readme.replace(heading[0], "") : readme);
        const sameAs = [...new Set(readme.match(/https:\/\/(?:www\.)?linkedin\.com\/in\/[A-Za-z0-9_-]+\/?/g) ?? [])];
        const headers = { "Content-Type": "application/json", Accept: "application/vnd.github+json" };
        if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
        const rendered = await fetchImpl(MARKDOWN_API, {
            method: "POST",
            headers,
            body: JSON.stringify({ text: markdown, mode: "gfm", context: "VehpuS/VehpuS" }),
        });
        if (!rendered.ok) return undefined;
        return { name, tagline, sameAs, markdown, html: (await rendered.text()).trim() };
    } catch {
        return undefined;
    }
}

/** Markdown without its links and emphasis marks, for JSON-LD text. */
const plainText = (markdown) => markdown.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[*_`]/g, "").trim();

/**
 * Fits the README (without the name heading) under the homepage's "About" heading: a heading that opens it is the
 * person's tagline, so it becomes a bold line, and the other headings start at level three and never skip a level,
 * as ora's no-JavaScript check asks. Returns the markdown and the tagline as plain text.
 */
export function tidyProfile(markdown) {
    const lines = markdown.trim().split("\n");
    const opening = /^#{1,6} +(.+)$/.exec(lines[0] ?? "");
    const tagline = opening?.[1].trim();
    if (tagline) lines[0] = `**${tagline}**`;
    let previous = 2;
    let fenced = false;
    const tidied = lines.map((line) => {
        if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
        const heading = !fenced && /^(#{1,6}) +(.+)$/.exec(line);
        if (!heading) return line;
        const level = Math.max(3, Math.min(heading[1].length, previous + 1));
        previous = level;
        return `${"#".repeat(level)} ${heading[2]}`;
    });
    return { markdown: `${tidied.join("\n").trim()}\n`, tagline: tagline && plainText(tagline) };
}

const escapeHtml = (text) =>
    String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const INTRO =
    "Projects by VehpuS, published on GitHub Pages. Each one lives under its own path on vehpus.github.io, with its own page, its source code on GitHub and plain-text files that describe it for AI agents.";
const FOR_AGENTS =
    "Every project here can be read without running JavaScript. The host's llms.txt links each project's own llms.txt, agents.md says where each project explains how an agent can use it, and the catalogs at /.well-known/ai-catalog.json and /.well-known/ard.json list every project's resources, including any Agent Skills, which are also indexed at /.well-known/agent-skills/index.json. AI search crawlers and agents acting for a person are welcome; robots.txt keeps each project's rules to its own path.";
const DESCRIPTION = "Projects by VehpuS on GitHub Pages, each with its own page and files for AI agents.";
const PERSON_DESCRIPTION = "Publishes the projects on vehpus.github.io.";
const FREE = "Every project on vehpus.github.io is free to use, with no account, no payment and no paid tier.";
const FREE_BUT_ACCOUNTS = "Every project on vehpus.github.io is free to use, with no payment and no paid tier.";

/** What each project that needs an account needs it for (`account` in sites.json), as sentences. */
const accountNotes = (listed) =>
    listed.filter(({ site }) => site.account).map(({ site, title }) => `${title} ${site.account}.`);

/** That the projects are free, and which of them need an account. */
const freeText = (listed) => {
    const notes = accountNotes(listed);
    return notes.length ? `${FREE_BUT_ACCOUNTS} ${notes.join(" ")}` : FREE;
};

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
    const person = {
        "@type": "Person",
        "@id": `${HOST}/#person`,
        name,
        ...(name !== OWNER.name ? { alternateName: OWNER.name } : {}),
        description: profile?.tagline ?? PERSON_DESCRIPTION,
        url: `${HOST}/`,
        image: OWNER.image,
        sameAs: [OWNER.profile, ...(profile?.sameAs ?? [])],
    };
    const jsonLd = {
        "@context": "https://schema.org",
        "@graph": [
            {
                "@type": "WebSite",
                "@id": `${HOST}/#website`,
                name: "vehpus.github.io",
                url: `${HOST}/`,
                description: DESCRIPTION,
                inLanguage: "en",
                publisher: { "@id": person["@id"] },
                // Every project here is free; the pricing page says so in words.
                offers: { "@type": "Offer", price: "0", priceCurrency: "USD", url: `${HOST}/pricing`, description: freeText(listed) },
                hasPart: listed.map(({ site, title, summary }) => ({
                    "@type": "WebPage",
                    name: title,
                    url: site.url,
                    ...(summary ? { description: summary } : {}),
                })),
            },
            person,
        ],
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
            <p><a href="/contact">Contact</a> · <a href="/privacy">Privacy</a> · <a href="/pricing">Pricing</a> · More on <a href="${OWNER.profile}">GitHub</a>.</p>
        </footer>
        <script type="module">${webmcpScript(listed)}</script>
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
        `[Contact](${HOST}/contact.md) · [Privacy](${HOST}/privacy.md) · [Pricing](${HOST}/pricing.md) · More on [GitHub](${OWNER.profile}).`,
        "",
    ].join("\n");
}

/**
 * The homepage's one WebMCP tool, `list_projects` (read-only): the projects and their files for agents, so a browser
 * agent on the homepage finds them without parsing the page. Registers only where the browser offers WebMCP.
 */
export function webmcpScript(listed) {
    const projects = listed.map((entry) => ({
        name: entry.title,
        url: entry.site.url,
        ...(entry.summary ? { summary: entry.summary } : {}),
        agent_files: Object.fromEntries(agentLinks(entry).map(([label, href]) => [label, href])),
    }));
    const description =
        "Lists the projects published on vehpus.github.io, each with its page and the files it offers AI agents (llms.txt, agents.md, an Agent Skill, its catalog). Use to find a project or where to start using one.";
    const data = JSON.stringify(projects).replace(/</g, "\\u003c");
    // The tool is written out as an object literal in the registerTool call, so a reader of the page's code (ora's
    // audit) can see its definition without running it.
    return `
            const projects = ${data};
            try {
                Promise.resolve(
                    (document.modelContext ?? navigator.modelContext)?.registerTool({
                        name: "list_projects",
                        description: ${JSON.stringify(description)},
                        inputSchema: { type: "object", properties: {} },
                        annotations: { readOnlyHint: true },
                        execute: async () => ({ content: [{ type: "text", text: JSON.stringify({ projects }) }] }),
                    })
                ).catch((error) => console.warn("list_projects was not registered", error));
            } catch (error) {
                console.warn("list_projects was not registered", error);
            }
        `;
}

/** Inline markdown (links and **bold**) to HTML, for the host's own short pages. */
const inlineHtml = (text) =>
    escapeHtml(text)
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
        .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, href) => `<a href="${href}">${label}</a>`);

/** A short markdown page (headings, paragraphs, "- " lists) as HTML. */
export function pageHtml({ title, description, path, markdown }) {
    const body = markdown
        .trim()
        .split(/\n{2,}/)
        .map((block) => {
            const heading = /^(#{1,3}) (.+)$/.exec(block);
            if (heading) return `            <h${heading[1].length}>${inlineHtml(heading[2])}</h${heading[1].length}>`;
            if (block.startsWith("- ")) {
                const items = block.split(/\n(?=- )/).map((item) => `                <li>${inlineHtml(item.slice(2).replace(/\n/g, " "))}</li>`);
                return `            <ul>\n${items.join("\n")}\n            </ul>`;
            }
            return `            <p>${inlineHtml(block.replace(/\n/g, " "))}</p>`;
        })
        .join("\n");
    return `<!doctype html>
<html lang="en">
    <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>${escapeHtml(title)}: vehpus.github.io</title>
        <meta name="description" content="${escapeHtml(description)}">
        <link rel="canonical" href="${HOST}/${path}">
        <link rel="alternate" type="text/markdown" href="/${path}.md">
        <style>
            :root { color-scheme: light dark; font-family: system-ui, sans-serif; line-height: 1.6; }
            body { max-width: 40rem; margin: 0 auto; padding: max(1.5rem, env(safe-area-inset-top)) 1.25rem 3rem; }
            a { color: LinkText; }
        </style>
    </head>
    <body>
        <main>
${body}
        </main>
        <footer>
            <p><a href="/">vehpus.github.io</a> · <a href="/contact">Contact</a> · <a href="/privacy">Privacy</a> · <a href="/pricing">Pricing</a></p>
        </footer>
    </body>
</html>
`;
}

/** The host's contact, privacy and pricing pages, in markdown, from the projects listed and the profile. */
export function hostPages(listed, profile) {
    const projects = listed.map(({ site, title }) => `- [${title}](${site.url})`).join("\n");
    const linkedin = profile?.sameAs?.[0];
    return {
        contact: {
            title: "Contact",
            description: "How to reach VehpuS, who publishes the projects on vehpus.github.io.",
            markdown: `# Contact

The projects on vehpus.github.io are published by ${OWNER.name}${profile?.name && profile.name !== OWNER.name ? ` (${profile.name})` : ""}. There is no contact form and no support desk; these are the ways to get in touch.

- **GitHub:** [github.com/VehpuS](${OWNER.profile}), where every project's source code lives.${linkedin ? `\n- **LinkedIn:** [${linkedin.replace(/^https:\/\/(www\.)?/, "").replace(/\/$/, "")}](${linkedin}).` : ""}
- **A problem or idea for a project:** open an issue in that project's GitHub repository, linked from the project's own page. That is the quickest way to get an answer, and others can see it too.

The projects:

${projects}

Agents acting for a person can read [llms.txt](${HOST}/llms.txt) and [agents.md](${HOST}/agents.md) for how each project can be used.`,
        },
        privacy: {
            title: "Privacy",
            description: "What vehpus.github.io collects (nothing) and who else may see your visit.",
            markdown: `# Privacy

vehpus.github.io is a set of static pages served by GitHub Pages. This page covers the host's own pages (the homepage, this page, the contact and pricing pages); each project says on its own page what it does with your data.

- **What is collected:** nothing. These pages have no accounts, no forms, no cookies and no analytics, and no server behind them other than GitHub Pages.
- **What your browser fetches:** the pages themselves, and the pictures in the profile on the homepage, which GitHub serves from github.com.
- **Agents:** the homepage offers browser agents one read-only tool, list_projects, which runs in your browser and sends nothing anywhere.
- **Who else sees anything:** GitHub Pages serves the site and keeps its own server logs, such as visitors' IP addresses, under [GitHub's privacy statement](https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement).
- **Questions:** see [Contact](${HOST}/contact).

The projects, each with its own notes:

${projects}`,
        },
        pricing: {
            title: "Pricing",
            description: freeText(listed),
            markdown: `# Pricing

${freeText(listed)} The projects are open source; each repository on GitHub says under which licence.

- **People:** use any project in your browser for free. ${accountNotes(listed).length ? "Nothing needs a payment method." : "Nothing needs an account or a payment method."}
- **AI agents:** read the pages, the llms.txt and agents.md files, the catalogs and the Agent Skills for free. There is no API key, no rate plan and no paid tier.
- **Limits:** none set by the site. GitHub Pages, which serves the site, has its own fair-use limits for very heavy traffic.

The projects:

${projects}`,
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
    const { sites, skills } = JSON.parse(readFileSync(join(ROOT, "sites.json"), "utf8"));
    const { problems, warnings, files } = await buildRoot({ sites, hostedSkills: skills, fetchImpl: fetchVia(origin) });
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

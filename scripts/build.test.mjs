import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";

import { checkOptions } from "./check-sites.mjs";
import { PROFILE_README, buildRoot, checkRobotsBlock, crawlerWarnings, tidyProfile } from "./build.mjs";

const SITE = { name: "singing-synthesis", url: "https://vehpus.github.io/singing-synthesis/" };
const SKILL = "---\nname: singing-synthesis\n---\n";
const PARTS = "https://vehpus.github.io/singing-synthesis/agent-root/";
const BLOCK = `# begin singing-synthesis
User-agent: *
Allow: /singing-synthesis/
Sitemap: https://vehpus.github.io/singing-synthesis/sitemap.xml
# end singing-synthesis
`;
const ENTRY = {
    identifier: "urn:air:vehpus.github.io:singing-synthesis:catalog",
    type: "application/ai-catalog+json",
    url: "https://vehpus.github.io/singing-synthesis/ai-catalog.json",
};
const SKILL_URL = "https://vehpus.github.io/singing-synthesis/skills/singing-synthesis/1.0.0/SKILL.md";
const LLMS = "# MusicXML Singer\n\n> Turn a MusicXML choir score into one synthesized voice per part.\n\nMore text.\n";
const digest = (text) => `sha256:${createHash("sha256").update(text).digest("hex")}`;

const fixtures = (overrides = {}) => ({
    [`${PARTS}robots.txt`]: BLOCK,
    [`${PARTS}ai-catalog-entry.json`]: JSON.stringify(ENTRY),
    [`${PARTS}agent-skills-entry.json`]: JSON.stringify({ name: "singing-synthesis", type: "skill-md", url: SKILL_URL, digest: digest(SKILL) }),
    [SKILL_URL]: SKILL,
    [`${SITE.url}llms.txt`]: LLMS,
    [`${SITE.url}agents.md`]: "# For agents\n",
    [PROFILE_README]: "### VehpuS\n\nWrites software and sings.\n",
    ["https://api.github.com/markdown"]: "<h3>VehpuS</h3>\n<p>Writes software and sings.</p>",
    ...overrides,
});
const serve = (files) => async (url) =>
    files[url] === undefined ? new Response("not found", { status: 404 }) : new Response(files[url], { status: 200 });

describe("buildRoot", () => {
    it("joins a site's pieces into the root files", async () => {
        const { problems, warnings, files } = await buildRoot({ sites: [SITE], fetchImpl: serve(fixtures()) });
        assert.deepEqual(problems, []);
        assert.deepEqual(warnings, []);
        assert.match(files["robots.txt"], /# begin singing-synthesis\nUser-agent: \*\nAllow: \/singing-synthesis\//);
        const catalog = JSON.parse(files[".well-known/ai-catalog.json"]);
        assert.deepEqual(catalog, {
            specVersion: "1.0",
            host: { displayName: "VehpuS", documentationUrl: "https://vehpus.github.io/" },
            entries: [ENTRY],
        });
        assert.equal(files[".well-known/ard.json"], files[".well-known/ai-catalog.json"]);
        const index = JSON.parse(files[".well-known/agent-skills/index.json"]);
        assert.equal(index.$schema, "https://schemas.agentskills.io/discovery/0.2.0/schema.json");
        assert.equal(index.skills[0].url, SKILL_URL);
    });

    it("writes a root llms.txt and agents.md that link each site's own, named from its llms.txt", async () => {
        const { problems, files } = await buildRoot({ sites: [SITE], fetchImpl: serve(fixtures()) });
        assert.deepEqual(problems, []);
        const llms = files["llms.txt"];
        assert.match(llms, /^# vehpus\.github\.io\n\n> /);
        assert.match(
            llms,
            /- \[MusicXML Singer\]\(https:\/\/vehpus\.github\.io\/singing-synthesis\/llms\.txt\): Turn a MusicXML choir score into one synthesized voice per part\./
        );
        assert.match(llms, /\(https:\/\/vehpus\.github\.io\/\.well-known\/ai-catalog\.json\)/);
        assert.ok(llms.length >= 100);
        const agents = files["agents.md"];
        assert.match(agents, /^# For agents on vehpus\.github\.io\n/);
        assert.match(agents, /\[MusicXML Singer\]\(https:\/\/vehpus\.github\.io\/singing-synthesis\/agents\.md\)/);
    });

    it("lists a site without an llms.txt or agents.md by its catalog link only, and refuses an llms.txt with no heading", async () => {
        const bare = fixtures();
        delete bare[`${SITE.url}llms.txt`];
        delete bare[`${SITE.url}agents.md`];
        const { problems, files } = await buildRoot({ sites: [SITE], fetchImpl: serve(bare) });
        assert.deepEqual(problems, []);
        assert.doesNotMatch(files["llms.txt"], /singing-synthesis\/llms\.txt/);
        assert.doesNotMatch(files["agents.md"], /singing-synthesis\/agents\.md/);
        assert.match(files["llms.txt"], /singing-synthesis\/ai-catalog\.json/);

        const result = await buildRoot({ sites: [SITE], fetchImpl: serve(fixtures({ [`${SITE.url}llms.txt`]: "no heading" })) });
        assert.match(result.problems.join("\n"), /llms\.txt should start with a "# " heading/);
    });

    it("writes a homepage, in HTML and markdown, that lists each site and says where agents start", async () => {
        const { problems, files } = await buildRoot({ sites: [SITE], fetchImpl: serve(fixtures()) });
        assert.deepEqual(problems, []);
        const html = files["index.html"];
        assert.match(html, /^<!doctype html>\n<html lang="en">/);
        assert.equal(html.match(/<h1>/g).length, 1);
        assert.match(html, /<link rel="canonical" href="https:\/\/vehpus\.github\.io\/">/);
        assert.match(html, /<meta property="og:type" content="website">/);
        assert.match(html, /<meta property="og:image" content="https:\/\/github\.com\/VehpuS\.png">/);
        assert.match(html, /<link rel="alternate" type="text\/markdown" href="\/index\.md">/);
        assert.match(html, /<a href="https:\/\/vehpus\.github\.io\/singing-synthesis\/">MusicXML Singer<\/a>/);
        const jsonLd = JSON.parse(/<script type="application\/ld\+json">([^<]+)<\/script>/.exec(html)[1]);
        const [website, person] = jsonLd["@graph"];
        assert.equal(website["@type"], "WebSite");
        assert.deepEqual(website.publisher, { "@id": person["@id"] });
        assert.deepEqual(website.offers, {
            "@type": "Offer",
            price: "0",
            priceCurrency: "USD",
            url: "https://vehpus.github.io/pricing",
            description: "Every project on vehpus.github.io is free to use, with no account, no payment and no paid tier.",
        });
        assert.equal(person["@type"], "Person");
        assert.ok(person.description);
        assert.equal(person.sameAs[0], "https://github.com/VehpuS");
        assert.ok(html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").length >= 500, "at least 500 characters of text");
        assert.match(files["index.md"], /^# VehpuS\n/);
        assert.match(files["index.md"], /\[MusicXML Singer\]\(https:\/\/vehpus\.github\.io\/singing-synthesis\/\)/);
    });

    it("puts the GitHub profile README on the homepage, rendered by GitHub, and names the person from its heading", async () => {
        const readme = "### 🦔 Ada Example\n##### Engineer\n\n- Likes music\n\n<!--\nhidden idea\n-->\n";
        const rendered = "<h5>Engineer</h5>\n<ul><li>Likes music</li></ul>";
        const requests = [];
        const files = fixtures({ [PROFILE_README]: readme });
        const fetchImpl = async (url, init) => {
            if (url === "https://api.github.com/markdown") {
                requests.push(JSON.parse(init.body));
                return new Response(rendered, { status: 200 });
            }
            return serve(files)(url);
        };
        const { problems, warnings, files: built } = await buildRoot({ sites: [SITE], fetchImpl });
        assert.deepEqual(problems, []);
        assert.deepEqual(warnings, []);
        assert.deepEqual(requests, [{ text: "**Engineer**\n\n- Likes music\n", mode: "gfm", context: "VehpuS/VehpuS" }]);
        const html = built["index.html"];
        assert.match(html, /<h1>Ada Example<\/h1>/);
        assert.match(html, /<section aria-labelledby="about">[\s\S]*<h5>Engineer<\/h5>[\s\S]*<li>Likes music<\/li>/);
        const jsonLd = JSON.parse(/<script type="application\/ld\+json">([^<]+)<\/script>/.exec(html)[1]);
        const person = jsonLd["@graph"][1];
        assert.equal(person.name, "Ada Example");
        assert.equal(person.alternateName, "VehpuS");
        assert.equal(person.description, "Engineer");
        assert.match(built["index.md"], /^# Ada Example\n/);
        assert.match(built["index.md"], /\*\*Engineer\*\*\n\n- Likes music/);
        assert.doesNotMatch(built["index.md"], /hidden idea/);
        // The README introduces the projects to people, so the page lists only what each site offers agents.
        assert.doesNotMatch(html, /<h2[^>]*>Projects<\/h2>/);
        assert.match(html, /<h3>What each site offers agents<\/h3>/);
        assert.match(html, /MusicXML Singer<\/a>: <a href="https:\/\/vehpus\.github\.io\/singing-synthesis\/llms\.txt">llms\.txt<\/a>/);
        assert.doesNotMatch(built["index.md"], /^## Projects$/m);
        assert.match(built["index.md"], /^- \[MusicXML Singer\]\(https:\/\/vehpus\.github\.io\/singing-synthesis\/\): \[llms\.txt\]/m);
    });

    it("builds the homepage without the profile, with a warning, when GitHub doesn't answer", async () => {
        const without = fixtures();
        delete without[PROFILE_README];
        const { problems, warnings, files } = await buildRoot({ sites: [SITE], fetchImpl: serve(without) });
        assert.deepEqual(problems, []);
        assert.match(warnings.join("\n"), /profile README/);
        assert.match(files["index.html"], /<h1>VehpuS<\/h1>/);
        // With no README to introduce them, the page lists the projects for people too.
        assert.match(files["index.html"], /<h2 id="projects">Projects<\/h2>/);
        assert.match(files["index.md"], /^## Projects$/m);
    });

    it("escapes a site's title and summary in the homepage", async () => {
        const llms = "# A <b> & C\n\n> Says \"<script>\"\n";
        const { files } = await buildRoot({ sites: [SITE], fetchImpl: serve(fixtures({ [`${SITE.url}llms.txt`]: llms })) });
        assert.match(files["index.html"], /A &lt;b&gt; &amp; C/);
        assert.doesNotMatch(files["index.html"], /<script>"/);
    });

    it("leaves out the skills index entry of a site without a skill", async () => {
        const files = fixtures();
        delete files[`${PARTS}agent-skills-entry.json`];
        const result = await buildRoot({ sites: [SITE], fetchImpl: serve(files) });
        assert.deepEqual(result.problems, []);
        assert.deepEqual(JSON.parse(result.files[".well-known/agent-skills/index.json"]).skills, []);
    });

    it("serves and lists the skill of a repository without a site, and leaves it out while its file is missing", async () => {
        const source = "https://raw.githubusercontent.com/VehpuS/example/main/skills/example/SKILL.md";
        const text = "---\nname: example\ndescription: >-\n  Does one thing.\n  Use when asked.\nlicense: MIT\n---\n\n# Example\n";
        const hostedSkills = [{ name: "example", source }];
        const build = (overrides) => buildRoot({ sites: [SITE], hostedSkills, fetchImpl: serve(fixtures(overrides)) });

        const { problems, files } = await build({ [source]: text });
        assert.deepEqual(problems, []);
        assert.equal(files[".well-known/agent-skills/example/SKILL.md"], text);
        assert.deepEqual(JSON.parse(files[".well-known/agent-skills/index.json"]).skills[1], {
            name: "example",
            type: "skill-md",
            description: "Does one thing. Use when asked.",
            url: "https://vehpus.github.io/.well-known/agent-skills/example/SKILL.md",
            digest: digest(text),
        });

        const missing = await build({});
        assert.deepEqual(missing.problems, []);
        assert.match(missing.warnings.join("\n"), /the skill example isn't at/);
        assert.equal(JSON.parse(missing.files[".well-known/agent-skills/index.json"]).skills.length, 1);

        const misnamed = await build({ [source]: text.replace("name: example", "name: other") });
        assert.match(misnamed.problems.join("\n"), /should have the name example/);
    });

    it("leaves out, with a warning, a site that serves none of its pieces yet", async () => {
        const profile = fixtures();
        const onlyProfile = { [PROFILE_README]: profile[PROFILE_README], ["https://api.github.com/markdown"]: profile["https://api.github.com/markdown"] };
        const result = await buildRoot({ sites: [SITE], fetchImpl: serve(onlyProfile) });
        assert.deepEqual(result.problems, []);
        assert.deepEqual(result.warnings, [`singing-synthesis serves no pieces at ${PARTS} yet; left out`]);
        assert.deepEqual(JSON.parse(result.files[".well-known/ai-catalog.json"]).entries, []);
    });

    it("stops on a missing piece, a skill whose digest doesn't match, or an entry outside the site", async () => {
        const missing = fixtures();
        delete missing[`${PARTS}robots.txt`];
        assert.match((await buildRoot({ sites: [SITE], fetchImpl: serve(missing) })).problems[0], /robots\.txt: expected status 200, got 404/);

        const changed = fixtures({ [SKILL_URL]: `${SKILL}changed\n` });
        assert.match((await buildRoot({ sites: [SITE], fetchImpl: serve(changed) })).problems[0], /digest .* doesn't match/);

        const outside = fixtures({ [`${PARTS}ai-catalog-entry.json`]: JSON.stringify({ ...ENTRY, url: "https://example.com/x.json" }) });
        assert.match((await buildRoot({ sites: [SITE], fetchImpl: serve(outside) })).problems[0], /should point under/);
    });
});

describe("checkRobotsBlock", () => {
    it("accepts rules under the site's path", () => {
        assert.deepEqual(checkRobotsBlock(SITE, BLOCK), []);
    });

    it("refuses rules, sitemaps and host-wide lines outside the site's path, and a missing begin or end line", () => {
        const block = `# begin singing-synthesis
User-agent: *
Disallow: /
Disallow:
Crawl-delay: 10
Sitemap: https://vehpus.github.io/other/sitemap.xml
`;
        const problems = checkRobotsBlock(SITE, block);
        assert.equal(problems.length, 5);
        assert.match(problems.join("\n"), /should end with "# end singing-synthesis"/);
        assert.match(problems.join("\n"), /"Disallow: \/" is outside \/singing-synthesis\//);
        assert.match(problems.join("\n"), /empty Disallow allows the whole host/);
        assert.match(problems.join("\n"), /Crawl-delay: 10" applies to the whole host/);
        assert.match(problems.join("\n"), /sitemap .* is outside/);
    });
});

describe("crawlerWarnings", () => {
    it("warns when one site names a crawler that another covers only through *", () => {
        const a = "# begin a\nUser-agent: GPTBot\nDisallow: /a/\n# end a";
        const b = "# begin b\nUser-agent: *\nDisallow: /b/private/\n# end b";
        assert.deepEqual(crawlerWarnings([["a", a], ["b", b]]), [
            "a names gptbot, so gptbot ignores b's rules for every crawler; b may want a gptbot group too",
        ]);
        assert.deepEqual(crawlerWarnings([["b", b]]), []);
    });
    it("fits the README's headings under the About heading: the tagline is bold, the rest start at three and never skip", () => {
        const { markdown, tagline } = tidyProfile(
            "##### Engineer @ [Acme](https://acme.example)\nhi\n\n#### Side projects\n\n###### Deep\n\n```\n# not a heading\n```\n"
        );
        assert.equal(tagline, "Engineer @ Acme");
        assert.equal(
            markdown,
            "**Engineer @ [Acme](https://acme.example)**\nhi\n\n### Side projects\n\n#### Deep\n\n```\n# not a heading\n```\n"
        );
    });

    it("links the person to the LinkedIn profile the README names", async () => {
        const readme = "### Ada\n[LinkedIn](https://www.linkedin.com/in/ada-example) and again https://www.linkedin.com/in/ada-example\n";
        const fetchImpl = async (url) =>
            url === "https://api.github.com/markdown" ? new Response("<p>x</p>") : serve(fixtures({ [PROFILE_README]: readme }))(url);
        const { files } = await buildRoot({ sites: [SITE], fetchImpl });
        const person = JSON.parse(/<script type="application\/ld\+json">([^<]+)<\/script>/.exec(files["index.html"])[1])["@graph"][1];
        assert.deepEqual(person.sameAs, ["https://github.com/VehpuS", "https://www.linkedin.com/in/ada-example"]);
        assert.match(files["contact.md"], /\[linkedin\.com\/in\/ada-example\]\(https:\/\/www\.linkedin\.com\/in\/ada-example\)/);
    });

    it("writes contact, privacy and pricing pages, each with at least 500 characters of text, linked from the homepage", async () => {
        const { files } = await buildRoot({ sites: [SITE], fetchImpl: serve(fixtures()) });
        for (const page of ["contact", "privacy", "pricing"]) {
            const html = files[`${page}.html`];
            assert.ok(html, page);
            assert.equal(html.match(/<h1>/g).length, 1, page);
            assert.ok(html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").length >= 500, `${page}: at least 500 characters`);
            assert.match(files[`${page}.md`], /^# /);
            assert.match(files["index.html"], new RegExp(`<a href="/${page}">`));
        }
        assert.match(files["pricing.md"], /free/);
        assert.match(files["llms.txt"], /\[Pricing\]\(https:\/\/vehpus\.github\.io\/pricing\.md\)/);
    });

    it("says which site needs an account, wherever it says the projects are free", async () => {
        const site = { ...SITE, account: "needs a Google account, and is invite-only for now" };
        const { problems, files } = await buildRoot({ sites: [site], fetchImpl: serve(fixtures()) });
        assert.deepEqual(problems, []);
        const note = "MusicXML Singer needs a Google account, and is invite-only for now.";
        for (const file of ["llms.txt", "pricing.md", "pricing.html", "index.html"]) {
            assert.ok(files[file].includes(note), `${file} doesn't say it`);
            assert.doesNotMatch(files[file], /no account|needs an account/, file);
        }
    });

    it("serves each site's about.md at /<site>.md", async () => {
        const about = "# About MusicXML Singer\n\nSings scores.\n";
        const { files } = await buildRoot({ sites: [SITE], fetchImpl: serve(fixtures({ [`${SITE.url}about.md`]: about })) });
        assert.equal(files["singing-synthesis.md"], about);
    });

    it("offers browser agents one read-only WebMCP tool on the homepage that lists the projects", async () => {
        const { files } = await buildRoot({ sites: [SITE], fetchImpl: serve(fixtures()) });
        const script = /<script type="module">([\s\S]*?)<\/script>/.exec(files["index.html"])[1];
        const registered = [];
        const document = { modelContext: { registerTool: (tool) => registered.push(tool) } };
        await new Function("document", "navigator", "console", `return (async () => {${script}})()`)(document, {}, console);
        await new Promise((done) => setTimeout(done, 0));
        assert.equal(registered.length, 1);
        assert.equal(registered[0].name, "list_projects");
        assert.deepEqual(registered[0].annotations, { readOnlyHint: true });
        const result = await registered[0].execute({});
        const { projects } = JSON.parse(result.content[0].text);
        assert.equal(projects[0].url, "https://vehpus.github.io/singing-synthesis/");
        assert.equal(projects[0].agent_files["llms.txt"], "https://vehpus.github.io/singing-synthesis/llms.txt");
        // Nothing registers, and nothing throws, in a browser without WebMCP.
        await new Function("document", "navigator", "console", `return (async () => {${script}})()`)({}, {}, console);
    });
});

describe("checkOptions", () => {
    it("asks for a skill and open crawlers unless the site says otherwise", () => {
        assert.deepEqual(checkOptions(SITE), { site: SITE.url, origin: undefined, closedTo: [], hasSkill: true });
        assert.deepEqual(checkOptions({ ...SITE, closedTo: ["GPTBot"], skill: false }, "http://localhost:4180"), {
            site: SITE.url,
            origin: "http://localhost:4180",
            closedTo: ["GPTBot"],
            hasSkill: false,
        });
    });
});

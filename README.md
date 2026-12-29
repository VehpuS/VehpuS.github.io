# vehpus.github.io

The root of `https://vehpus.github.io`. The sites live in their own repositories and are served under their own paths
(such as `/singing-synthesis/`). Some files only count at a host's root: `robots.txt` (RFC 9309) and everything under
`/.well-known/` (RFC 8615). This repository builds those from what each site publishes, so agents and crawlers can
find every site.

## What gets built

| File | From |
|---|---|
| `robots.txt` | each site's `agent-root/robots.txt` block, between its `# begin <site>` and `# end <site>` lines |
| `/.well-known/ai-catalog.json` and `/.well-known/ard.json` | one ARD v1.0 catalog, with a `host` naming VehpuS and the homepage, and with each site's `agent-root/ai-catalog-entry.json` as a nested entry pointing to the site's own catalog |
| `/.well-known/agent-skills/index.json` | each site's `agent-root/agent-skills-entry.json`, when it has a skill; the build checks its digest (discovery schema 0.2.0), then the skills under `skills` in `sites.json` |
| `/.well-known/agent-skills/<name>/SKILL.md` | the `SKILL.md` of a repository that has no site of its own, copied from its `main` |
| `/` (`index.html`) and `/index.md` | the host's homepage: the GitHub profile README ([VehpuS/VehpuS](https://github.com/VehpuS/VehpuS), rendered by GitHub's markdown API at build time, so the two stay in sync; its first heading is the page's H1), then each site with its summary and where agents start; WebSite JSON-LD names the person as publisher. Without the profile the build warns and leaves it out |
| `/llms.txt` and `/agents.md` | each site's own `llms.txt` (its first heading and summary line name it) and `agents.md`, linked when the site serves them |
| `/.well-known/poppy.json` | `static/.well-known/poppy.json`: website-only, saying agents may browse every site as signed-out visitors |

## Each site owns its block

A site changes its rules by changing its own pieces; nothing here is edited by hand for one site. The build refuses a
block whose rules or sitemap reach outside the site's own path, or that sets host-wide lines such as `Crawl-delay`.
It warns when one site names a crawler that another site covers only through `User-agent: *`, since a crawler that is
named somewhere ignores every `*` group.

To add a site, add it to `sites.json` and have it serve the pieces at `<site>/agent-root/`. Say in `sites.json` what sets
it apart: `account` when it needs one (a phrase that follows its name, used wherever the host says its projects are
free), `closedTo` for the crawlers its robots block keeps out, and `"skill": false` while it has no Agent Skill.

To serve only an Agent Skill, from a repository without a site, add its name and raw `SKILL.md` address to `skills` in
`sites.json`.

## When it rebuilds

On every push to `main`, daily, and when a site's deploy sends a `site-updated` dispatch (it needs a token with access
to this repository, kept in that site's `ROOT_SITE_DISPATCH_TOKEN` secret). Before deploying, the workflow serves the
new files with the live sites behind them and runs each site's discovery check
(`VehpuS/singing-synthesis`, at the commit pinned in `discovery-check.json`); after deploying, it runs the check
again on the live host.

The workflow deploys with GitHub Actions, so Settings → Pages → Build and deployment → Source must be
"GitHub Actions". There is no Jekyll build, so `/.well-known/` is served.

## Locally

```sh
npm test
npm run build            # into _site/, from the live sites' pieces
node scripts/serve.mjs   # serves _site/ at http://localhost:4180/, other paths from the live host
```

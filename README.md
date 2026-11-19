# Pump.fun GitHub Claims 🛠️ 💊🟢

<!-- three.ws:badges -->
[![GitHub stars](https://img.shields.io/github/stars/nirholas/pumpfun-github-claims?style=flat&logo=github)](https://github.com/nirholas/pumpfun-github-claims/stargazers) [![Last commit](https://img.shields.io/github/last-commit/nirholas/pumpfun-github-claims?style=flat)](https://github.com/nirholas/pumpfun-github-claims/commits) [![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen?style=flat)](https://github.com/nirholas/pumpfun-github-claims/pulls) [![AI agent friendly](https://img.shields.io/badge/AI%20agents-AGENTS.md%20%2B%20llms.txt-6d5dfc?style=flat)](https://github.com/nirholas/pumpfun-github-claims/blob/HEAD/AGENTS.md)
<!-- /three.ws:badges -->


**First-time fee claims for GitHub-linked coins.** Price, market cap, developer
history, project activity, socials and more — a read-only Telegram feed.

[Follow @pumpfunclaims](https://t.me/pumpfunclaims) ·
[Product rules](docs/product.md) · [Architecture](docs/architecture.md) ·
[Implementation status](docs/implementation-status.md)

## The signal

Someone discovers a developer's project, launches a coin around it and delegates
trading-fee rewards to the developer's GitHub identity. When the developer
collects those rewards, traders get a new reason to investigate the project.
This feed is built to surface that moment quickly, with the context needed to
assess the developer and coin.

The developer need not launch the token or publish its CA in GitHub. A developer
may have many coins delegated to them and choose to support a particular one.
The claim and that ongoing choice are separate facts.

## How traders should read the labels

| Label | Meaning |
| --- | --- |
| **Transaction-Attributed GitHub Fee Claim** | This transaction names the coin and distributes its fees to the claimed GitHub fee account. |
| **Fee-History-Attributed GitHub Fee Claim** | The claim transaction names no coin, but one coin paid at least 90% of the withdrawn fees into this exact fee account since its previous claim, and those distributions cover at least 90% of the withdrawal. |
| **Verified GitHub Fee Claim** | Claiming username exactly matches the repository owner in token metadata. |
| **Creator-Wallet GitHub Fee Claim** | Recipient wallet also created the token; repository ownership is not established. |
| **Identity Mismatch** | Claiming username differs from the metadata repository owner; a lookalike is possible. |
| **Unverified** | The withdrawal is real, but the GitHub-to-coin relationship is not proven. |
| **Unresolved** | Neither the transaction nor the fee account's distributions since its previous claim attribute the withdrawal to one coin; it is not published as a trading alert. |

“First” means the GitHub fee account's first-ever withdrawal, proven by the lifetime totals in the on-chain claim event.
Claims that look like impersonation are held, not posted: a GitHub account
younger than 30 days claiming a coin that is either a smaller copy of a
same-name coin or points at a repository created in the last 7 days. A
lookalike account can make the repository owner match by construction, so that
match alone never vouches for a new account.

Trade buttons are limited to verified relationships. Every card is a research
lead, not an endorsement.

## One alert per GitHub fee account

| Claim | Notify? |
| --- | --- |
| A GitHub account withdraws delegated fees for the first time ever | Yes, naming the coin the withdrawal is attributed to |
| The same account withdraws again, on the same coin or any other | No |
| One first-ever withdrawal pays several coins | Once |
| A first-ever withdrawal cannot be attributed to a coin | No card; the event stays on the API as unresolved |
| Another token has the same name but a different CA | It is a different coin |

The key is the **numeric GitHub user ID**, and "first-ever" is read from the
lifetime totals in the on-chain claim event, so a restart or a lost history
volume cannot make a repeat claimer look new. Mere delegation does not
trigger an alert.

The [product contract](docs/product.md) explains this using the owner's
three.ws / THREE example and sets out attribution, history and delivery rules.

## Project status

This is the standalone home for the concept, extracted from
[nirholas/pump-fun-sdk](https://github.com/nirholas/pump-fun-sdk). It includes the
existing TypeScript monitor, enrichment clients, Telegram delivery, diagnostics
and tests. The source can build and run independently of the general SDK.

The runtime attributes a withdrawal to a coin from `DistributeCreatorFeesEvent`
evidence: in the claim transaction itself, or in the fee account's
distributions since its previous claim. It never selects a mint by market cap
or by a historical shared-PDA candidate list. Unattributed withdrawals remain in
the event/API stream without producing a channel card. A fee sweep, which only
moves fees into the creator vault ahead of a claim, is never treated as a claim. See the
[2026-09-15 repair audit](docs/audit-2026-09-15.md) for evidence and limitations.

This repository's creation does not change the live channel deployment.

## Local development

Requires Node.js 22 or newer.

```bash
npm ci
npm run check
```

`check` runs typechecking, lint, tests and a build. No wallet, Telegram credentials or
live channel access is required for these checks.

To operate a configured instance:

```bash
cp .env.example .env
# Set your bot token, numeric channel ID and RPC endpoints in .env.
npm run build
npm start
```

`npm start` is the real publisher and can send alerts to the configured channel.
For diagnostics, persistence and migration, read [operations](docs/operations.md).
The example selects the GitHub claims profile; other feed paths remain in the
inherited source for compatibility but are disabled by that profile.

## Community

**PumpFun Tracker [Github Claims] 🛠️ 💊🟢 — Pump.fun GitHub Claims**

- Feed: [t.me/pumpfunclaims](https://t.me/pumpfunclaims)
- Suggestions: DM [@nichxbt](https://t.me/nichxbt)
- Related bots: [@pfclaimsbot](https://t.me/pfclaimsbot), [@cryptocurrencyvisionbot](https://t.me/cryptocurrencyvisionbot)
- Graduation channel: [@migratedpumpfun](https://t.me/migratedpumpfun)

More channels coming soon. These are community links; verify the actual posting
bot through the deployment configuration.

## Source and license

See [provenance](docs/provenance.md) for the extraction revision and boundaries.
Copyright 2026 nirholas. The upstream [license](LICENSE) is preserved; this
public repository does not grant an open-source license.

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=nirholas/pumpfun-github-claims&type=Date)](https://www.star-history.com/#nirholas/pumpfun-github-claims&Date)

<!-- three.ws:growth -->
## Support the project

If pumpfun-github-claims saves you time, **[star it on GitHub](https://github.com/nirholas/pumpfun-github-claims)**. Stars are how other developers and AI agents find the repositories worth trusting, and they cost you one click.

Know someone who would use it? [Post on X](https://twitter.com/intent/tweet?text=pumpfun-github-claims%3A%20Pump.fun%20GitHub%20Claims%3A%20first-time%20fee%20claims%20for%20GitHub-linked%20coins&url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fpumpfun-github-claims) · [Share on Bluesky](https://bsky.app/intent/compose?text=pumpfun-github-claims%3A%20Pump.fun%20GitHub%20Claims%3A%20first-time%20fee%20claims%20for%20GitHub-linked%20coins%20https%3A%2F%2Fgithub.com%2Fnirholas%2Fpumpfun-github-claims) · [Share on LinkedIn](https://www.linkedin.com/sharing/share-offsite/?url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fpumpfun-github-claims) · [Submit to Hacker News](https://news.ycombinator.com/submitlink?u=https%3A%2F%2Fgithub.com%2Fnirholas%2Fpumpfun-github-claims&t=pumpfun-github-claims%3A%20Pump.fun%20GitHub%20Claims%3A%20first-time%20fee%20claims%20for%20GitHub-linked%20coins) · [Share on Reddit](https://www.reddit.com/submit?url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fpumpfun-github-claims&title=pumpfun-github-claims%3A%20Pump.fun%20GitHub%20Claims%3A%20first-time%20fee%20claims%20for%20GitHub-linked%20coins)

## Built for AI agents too

Coding agents and LLM tooling can read this repo directly: [AGENTS.md](./AGENTS.md), [llms.txt](./llms.txt), [llms-full.txt](./llms-full.txt). Point an agent at `https://github.com/nirholas/pumpfun-github-claims` and it has the context it needs.

## More from the same author

- [All repositories by nirholas](https://github.com/nirholas/nirholas#readme): the full catalog, grouped by topic
- [three.ws](https://three.ws): the platform for 3D AI agents with Solana wallets, a skill marketplace and x402 payments
- Questions or ideas: [open an issue](https://github.com/nirholas/pumpfun-github-claims/issues) or [start a discussion](https://github.com/nirholas/pumpfun-github-claims/discussions)

## Contributors

[![Contributors](https://contrib.rocks/image?repo=nirholas/pumpfun-github-claims)](https://github.com/nirholas/pumpfun-github-claims/graphs/contributors)

<!-- /three.ws:growth -->

<!-- nirholas:watermark -->

---

<p align="center">
  Built by <a href="https://github.com/nirholas"><b>nirholas</b></a> · <a href="https://x.com/nichxbt">@nichxbt</a> · <a href="https://github.com/nirholas">github.com/nirholas</a>
</p>

<!-- /nirholas:watermark -->

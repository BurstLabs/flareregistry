# Flare Registry

A self-service registry for FTSO signal providers on Flare and Songbird. Live at
[flareregistry.com](https://flareregistry.com). Built by [Burst Labs](https://www.burstlabs.io).

A provider connects the wallet for their on-chain address, signs a challenge to prove they
control it, and manages their own listing. The result is published as a `providerlist.json`
feed that is compatible with the standard provider-list schema, so any wallet that reads that
list can read Flare Registry unchanged.

Only addresses registered on-chain as FTSO signal providers (on Flare or Songbird) can list, so
the registry only ever contains real providers. The whole codebase, including the qualification
rules that decide listing, is open source here for anyone to audit and reproduce.

Reading the feed: **[CONSUMERS.md](CONSUMERS.md)**. Why the registry exists:
[flareregistry.com/why](https://flareregistry.com/why).

## Highlights

- **Self-service listing.** Sign in with your wallet and edit your listing instantly; it appears
  in the feed right away.
- **Cryptographic ownership.** A listing is editable only by the wallet that signed for its
  address.
- **Live on-chain metrics.** Fee, vote power, feed coverage, and per-epoch rewards, sourced from
  Flare's published reward data (`flare-foundation/fsp-rewards`).
- **Transparent, automatic qualification.** A Qualified status is computed automatically from
  on-chain data, with every criterion shown as a pass/fail.
- **Registered providers only.** Listing requires an on-chain registered FTSO address, so the
  registry cannot be polluted with arbitrary addresses.
- **Checkable by the reader.** The feed names a published JSON Schema, and every entry carries
  the SHA-256 of its logo, so a consumer can validate the document and confirm the image it
  serves is the one we published rather than taking either on trust.
- **Open source and auditable.** The listing logic is code anyone can read. Open, documented API
  plus a stable feed URL. See [/api](https://flareregistry.com/api).

## Qualification

Each provider is evaluated against an automatable set of trust and availability criteria,
sourced from Flare's published reward data:

- **Address on website** (required for new providers; waived for established ones by on-chain tenure)
- **Active in the last ~30 days** (present and submitting in at least 1 of the last 9 reward epochs; only a provider absent from all 9 fails)
- **Counts toward consensus** (a non-zero signing weight, so its submissions count; at the current network size about 200,000 FLR or 10,000 SGB of vote power, rising as the network grows)
- **One provider per network** (a single registered entity per network)

A provider is **Qualified** when all automatable checks pass. Qualification **latches**: once
earned, a provider stays qualified, and the only way to lose it is to stop submitting prices for
60 days (~17 epochs), after which it must re-qualify from scratch. The feed exposes how close a
provider is to revocation (`qualification.epochsUntilRevoke`).

Items that cannot be verified on-chain (private node, in-house/open-source algorithm) are
provider-attested and shown labeled as self-declared. Independence / no-collusion is not
auto-judged; Qualified is a performance and identity signal, not a sybil guarantee.

## How ownership verification works

1. The provider enters the on-chain address they want to claim.
2. The server issues a one-time challenge (a SIWE message containing a nonce).
3. The provider signs it with the wallet for that address.
4. The server recovers the signer and confirms it equals the claimed address before saving.

Sign in with your **identity address** (any of the five registered addresses is accepted, but
the identity address gives the strongest on-chain match). On Flare and Songbird the address must
be a registered on-chain FTSO entity; the testnets (Coston, Coston2) are exempt since they have
no reward data to check against. The feed exposes all five of an entity's registered addresses
under `flareregistry.entity` (identity, submit, submit-signatures, signing-policy, delegation).

## Supported chains

| Network  | chainId |
|----------|---------|
| Flare    | 14      |
| Songbird | 19      |
| Coston   | 16      |
| Coston2  | 114     |

## Endpoints

- `GET  /api/feed/providerlist.json` — the wallet-compatible feed. Also published as a static
  file at `raw.githubusercontent.com/BurstLabs/flareregistry/main/providerlist.json`.
- `GET  /providerlist.schema.json` — the JSON Schema that feed conforms to, named in its
  `$schema`. Checked against the generator on every build, so it cannot fall behind the document.
- `GET  /api/v1/providers` — the same data in a versioned envelope.
- `GET  /api/feed/validators.json`, `/api/feed/yield.json` — validator stats and delegator yield.
- `GET  /api/feed/coston2/providerlist.json`, `/api/feed/coston2/yield.json` — the test network.
- `GET  /api/provider/:address` — a single provider profile.
- `POST /api/auth/nonce`, `POST /api/auth/verify` — sign-in.
- `POST /api/provider`, `POST /api/provider/logo` — manage a listing (authenticated).

How to read it, including what `listed` and `status` mean and what not to infer from them:
[CONSUMERS.md](CONSUMERS.md). Field-by-field reference: [/api](https://flareregistry.com/api).

A provider that stops submitting is **not** removed from the feed. It keeps its entry with
`listed: false` and `status: "departed"`, because the chain still carries its registration and a
consumer still needs a name for it. `/api/feed/archived.json`, which used to hold those entries
separately, was removed on 5 November 2026.

## Logo assets

Logos are committed for the provider on upload and served from GitHub's raw CDN, keyed by the
EIP-55 checksummed address: `assets/<checksumAddress>.png`. Square PNG, 128-256 px per side,
<= 24 KB, enforced on upload and applied to mirrored images too. Transparency is recommended and
not required; an opaque mark is a valid logo.

Each feed entry carries `flareregistry.logoHash`, the SHA-256 of the bytes at its `logoURI`, so a
consumer can confirm the image it serves is the one we published.

## Stack

Next.js 16 (App Router) · TypeScript · Postgres (Prisma) · SIWE wallet auth (viem) · Tailwind
(dark/light) · 7-language i18n (EN/ES/ZH/JA/KO/DE/FR).

## Getting started

```bash
npm install
cp .env.example .env        # set DATABASE_URL, SESSION_SECRET, GITHUB_ASSETS_TOKEN
npm run db:push             # create tables
npm run dev
```

## Deploy

Production deploy is a single script on the server: `./deploy.sh` (git reset, prisma generate,
migrate deploy, build, pm2 restart, health check). On-chain metrics are ingested from
`flare-foundation/fsp-rewards` on a 6-hour cron.

## License

Copyright (c) 2026 Burst Labs (https://www.burstlabs.io).

Three different things live in this repository and they carry three different
terms.

| What | Terms |
| --- | --- |
| The software (`src/`, `prisma/`, `scripts/`, config) | **AGPL-3.0**. See [LICENSE](LICENSE). |
| `providerlist.json` and `public/providerlist.schema.json`, the published list and its schema | **CC BY 4.0**. See [LICENSE-DATA](LICENSE-DATA). |
| `assets/*.png`, the provider logos | Not ours to license. See [assets/NOTICE.md](assets/NOTICE.md). |

**Reading, auditing and reproducing the listing logic is explicitly allowed**,
and is the reason this repository is public. AGPL-3.0 is an OSI-approved open
source licence; it adds one obligation that matters here, in section 13: if you
run a modified version of this software as a network service, you must offer
your users its complete source.

**Consuming the list is explicitly allowed, commercially included.** The data is
licensed separately and permissively so that wallets, explorers and dashboards
never have to reason about the software licence. The same list is served live at
`/api/feed/providerlist.json` under the same terms.

Versions published before 29 October 2026 were released under the MIT licence.
That grant cannot be withdrawn and continues to apply to those versions.

## Built by

[Burst Labs](https://www.burstlabs.io).

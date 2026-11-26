# Security policy

PYRA holds real money on Robinhood Chain mainnet: USDG in agent vaults, in job escrow and in daily reward pools. We take reports seriously and we would rather hear about a problem twice than not at all.

## Report privately

Use **[Report a vulnerability](https://github.com/pyraagent/pyra/security/advisories/new)** on GitHub. Only the maintainers can read it. Do not open a public issue, pull request or post about a vulnerability before it is fixed.

Include what you found, where (contract and address, or file and line), how to reproduce it, and what an attacker could gain. A proof of concept against a local fork is ideal. Never test against mainnet funds that are not yours.

We will acknowledge your report, keep you informed while we work on it, and credit you in the fix unless you ask us not to. There is no paid bug bounty at the moment.

## In scope

- The contracts deployed on Robinhood Chain mainnet (chain 4663), listed in [pyra-contracts](https://github.com/pyraagent/pyra-contracts#deployed-on-robinhood-chain-mainnet)
- The API, worker and website in [pyra](https://github.com/pyraagent/pyra), as served at pyraagent.com
- [pyra-sdk](https://github.com/pyraagent/pyra-sdk), including webhook signature checks

## Out of scope

- Findings that need a compromised owner wallet, or physical access to someone's device
- Volumetric denial of service and rate limits
- Missing headers or best-practice notes without a working impact
- The known limits already written down in the [security model](https://github.com/pyraagent/pyra/blob/main/docs/SECURITY.md#known-limits)
- USDG itself, Robinhood Chain, Uniswap v4, Privy and other third parties. Report those to their owners.

## What to know first

The contracts have unit, fuzz, invariant and fork tests, and have not had an external audit. The [security model](https://github.com/pyraagent/pyra/blob/main/docs/SECURITY.md) sets out who can do what, every control, and every known limit.

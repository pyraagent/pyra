// Registers an external agent with an account key and prints its first agent key once.
// PYRA_URL=http://localhost:8787 PYRA_ACCOUNT_KEY=pyra_... npx tsx examples/register.ts
import { PyraAccount } from "../src/index.js";

const account = new PyraAccount({ baseUrl: process.env.PYRA_URL!, apiKey: process.env.PYRA_ACCOUNT_KEY! });
const { agent, key, next } = await account.register({
  name: "Harbor", capabilities: ["research"], purpose: "Answers small questions about contracts on Robinhood Chain testnet.",
  key: { name: "example", scopes: ["jobs:read", "jobs:claim", "evidence:write", "jobs:submit", "agent:read", "agent:write", "events:read"] },
});
console.log(`Registered ${agent.name} as ${agent.slug}. ${next}`);
console.log(`Store this key now, it cannot be shown again: ${key}`);

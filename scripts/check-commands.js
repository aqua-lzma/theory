import { REST, Routes } from 'discord.js';
import { readFileSync } from 'node:fs';
import { loadConfig } from '../src/config.js';

const cfg = loadConfig();
const env = Object.fromEntries(
  readFileSync('.env', 'utf8').trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])
);
const rest = new REST({ version: '10' }).setToken(env.DISCORD_TOKEN);
const appId = (await rest.get(Routes.user('@me'))).id;

const globalCmds = await rest.get(Routes.applicationCommands(appId));
console.log('GLOBAL commands:', globalCmds.length === 0 ? '(none — wiped ok)' : JSON.stringify(globalCmds.map((c) => c.name)));

const guildCmds = await rest.get(Routes.applicationGuildCommands(appId, cfg.guildId));
console.log('GUILD commands:', guildCmds.length);
for (const c of guildCmds) {
  console.log(`  /${c.name} - ${c.description}`);
  for (const o of c.options || []) console.log(`     option: ${o.name} (type ${o.type})`);
}

require('dotenv').config();
const { REST, Routes } = require('discord.js');
const { commands } = require('./index.js');

const TOKEN = process.env.DISCORD_TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;
const GUILD_ID = process.env.GUILD_ID;

for (const [name, value] of Object.entries({ DISCORD_TOKEN: TOKEN, CLIENT_ID, GUILD_ID })) {
  if (!value) {
    console.error(`❌ Fehlende Umgebungsvariable "${name}". Bitte .env prüfen.`);
    process.exit(1);
  }
}

async function main() {
  const commandData = Object.values(commands).map((cmd) => cmd.data.toJSON());
  const rest = new REST().setToken(TOKEN);

  console.log(`Registriere ${commandData.length} Slash-Command(s) für Guild ${GUILD_ID} ...`);
  const data = await rest.put(Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID), { body: commandData });

  console.log(`✅ ${data.length} Slash-Command(s) registriert:`);
  for (const cmd of data) console.log(`   /${cmd.name}`);
}

main().catch((err) => {
  console.error('❌ Fehler beim Registrieren:', err);
  process.exit(1);
});

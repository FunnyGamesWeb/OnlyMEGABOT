require('dotenv').config();
const fs = require('fs');
const path = require('path');
const {
  Client,
  GatewayIntentBits,
  SlashCommandBuilder,
  MessageFlags,
  ChannelType,
  PermissionsBitField,
} = require('discord.js');

// ============================================================
// KONFIGURATION
// ============================================================

const TOKEN = process.env.DISCORD_TOKEN;
const LINK_CHANNEL_ID = process.env.LINK_CHANNEL_ID;
const ALLOWED_ROLE_ID = process.env.ALLOWED_ROLE_ID;
const LINKS_FILE = path.join(__dirname, 'links.json');
const MAX_MESSAGE_LENGTH = 1900; // Discord-Limit ist 2000, wir lassen Puffer

for (const [name, value] of Object.entries({ DISCORD_TOKEN: TOKEN, LINK_CHANNEL_ID, ALLOWED_ROLE_ID })) {
  if (!value) {
    console.error(`❌ Fehlende Umgebungsvariable "${name}". Bitte .env prüfen.`);
    process.exit(1);
  }
}

// ============================================================
// SPEICHERUNG (links.json)
// ============================================================

function ensureStorageFile() {
  if (!fs.existsSync(LINKS_FILE)) {
    fs.writeFileSync(LINKS_FILE, JSON.stringify({ links: [] }, null, 2), 'utf-8');
  }
}

function loadLinks() {
  ensureStorageFile();
  const raw = fs.readFileSync(LINKS_FILE, 'utf-8');

  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new Error(`links.json enthält kein gültiges JSON und wird zum Schutz vor Datenverlust NICHT überschrieben. (${err.message})`);
  }
  if (!data || !Array.isArray(data.links)) {
    throw new Error('links.json hat nicht das erwartete Format { "links": [...] }.');
  }
  return data.links;
}

function saveLinks(links) {
  const tmpPath = `${LINKS_FILE}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify({ links }, null, 2), 'utf-8');
  fs.renameSync(tmpPath, LINKS_FILE);
}

function addLink(link) {
  const links = loadLinks();
  links.push(link);
  saveLinks(links);
  return links;
}

// ============================================================
// HILFSFUNKTIONEN
// ============================================================

function isValidUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') return false;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function hasAllowedRole(member) {
  return Boolean(member?.roles?.cache?.has(ALLOWED_ROLE_ID));
}

function chunkLinks(links) {
  const chunks = [];
  let current = '';
  for (const link of links) {
    const candidate = current ? `${current}\n${link}` : link;
    if (candidate.length > MAX_MESSAGE_LENGTH) {
      if (current) chunks.push(current);
      current = link;
    } else {
      current = candidate;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

async function resolveTargetChannel(client, interaction) {
  const channel = await client.channels.fetch(LINK_CHANNEL_ID).catch(() => null);

  if (!channel) {
    await interaction.reply({
      content: '❌ Der konfigurierte Ziel-Channel konnte nicht gefunden werden. Bitte LINK_CHANNEL_ID prüfen.',
      flags: MessageFlags.Ephemeral,
    });
    return null;
  }

  if (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement) {
    await interaction.reply({
      content: '❌ Der konfigurierte Ziel-Channel ist kein Text-Channel.',
      flags: MessageFlags.Ephemeral,
    });
    return null;
  }

  const botPermissions = channel.permissionsFor(channel.guild.members.me);
  if (!botPermissions || !botPermissions.has(PermissionsBitField.Flags.SendMessages)) {
    await interaction.reply({
      content: `❌ Ich habe keine Berechtigung, in <#${LINK_CHANNEL_ID}> zu schreiben.`,
      flags: MessageFlags.Ephemeral,
    });
    return null;
  }

  return channel;
}

// ============================================================
// SLASH-COMMANDS: Definition + Ausführung
// ============================================================

const commands = {
  new: {
    data: new SlashCommandBuilder()
      .setName('new')
      .setDescription('Speichert einen neuen Link und sendet ihn in den Link-Channel.')
      .addStringOption((option) =>
        option.setName('link').setDescription('Der zu speichernde Link, z. B. https://example.com').setRequired(true)
      ),

    async execute(interaction) {
      if (!hasAllowedRole(interaction.member)) {
        return interaction.reply({ content: '❌ Du hast nicht die erforderliche Rolle für diesen Befehl.', flags: MessageFlags.Ephemeral });
      }

      const link = interaction.options.getString('link', true).trim();

      if (!link) {
        return interaction.reply({ content: '⚠️ Bitte gib einen Link an, z. B. `/new https://example.com`.', flags: MessageFlags.Ephemeral });
      }
      if (!isValidUrl(link)) {
        return interaction.reply({ content: `⚠️ "${link}" ist kein gültiger Link.`, flags: MessageFlags.Ephemeral });
      }

      const targetChannel = await resolveTargetChannel(interaction.client, interaction);
      if (!targetChannel) return;

      let updatedLinks;
      try {
        updatedLinks = addLink(link);
      } catch (err) {
        console.error('[/new] Speicherfehler:', err);
        return interaction.reply({ content: '❌ Fehler beim Speichern des Links. Der Link wurde nicht gesendet.', flags: MessageFlags.Ephemeral });
      }

      try {
        await targetChannel.send(link);
      } catch (err) {
        console.error('[/new] Sendefehler:', err);
        return interaction.reply({
          content: `⚠️ Link wurde gespeichert (jetzt ${updatedLinks.length}), konnte aber nicht in <#${LINK_CHANNEL_ID}> gesendet werden.`,
          flags: MessageFlags.Ephemeral,
        });
      }

      await interaction.reply({
        content: `✅ Link gespeichert und in <#${LINK_CHANNEL_ID}> gesendet. (Insgesamt: ${updatedLinks.length})`,
        flags: MessageFlags.Ephemeral,
      });
    },
  },

  all: {
    data: new SlashCommandBuilder().setName('all').setDescription('Sendet alle gespeicherten Links in den Link-Channel.'),

    async execute(interaction) {
      if (!hasAllowedRole(interaction.member)) {
        return interaction.reply({ content: '❌ Du hast nicht die erforderliche Rolle für diesen Befehl.', flags: MessageFlags.Ephemeral });
      }

      let links;
      try {
        links = loadLinks();
      } catch (err) {
        console.error('[/all] Ladefehler:', err);
        return interaction.reply({ content: '❌ Fehler beim Laden der gespeicherten Links.', flags: MessageFlags.Ephemeral });
      }

      if (links.length === 0) {
        return interaction.reply({ content: 'ℹ️ Es sind noch keine Links gespeichert. Füge welche mit `/new <link>` hinzu.', flags: MessageFlags.Ephemeral });
      }

      const targetChannel = await resolveTargetChannel(interaction.client, interaction);
      if (!targetChannel) return;

      try {
        for (const chunk of chunkLinks(links)) {
          await targetChannel.send(chunk);
        }
      } catch (err) {
        console.error('[/all] Sendefehler:', err);
        return interaction.reply({ content: `⚠️ Fehler beim Senden in <#${LINK_CHANNEL_ID}>. Ggf. wurden nicht alle Links gesendet.`, flags: MessageFlags.Ephemeral });
      }

      await interaction.reply({ content: `✅ Alle ${links.length} Links wurden in <#${LINK_CHANNEL_ID}> gesendet.`, flags: MessageFlags.Ephemeral });
    },
  },

  bypass: {
    data: new SlashCommandBuilder()
      .setName('bypass')
      .setDescription('Überprüft und leitet einen Link weiter')
      .addStringOption(option =>
        option.setName('link')
          .setDescription('Der zu überprüfende Link')
          .setRequired(true)
      ),
    async execute(interaction) {
      const inputUrl = interaction.options.getString('link');
      await interaction.reply({ content: `🔍 Überprüfe Link...`, flags: MessageFlags.Ephemeral });

      try {
        const response = await fetch(inputUrl, {
          redirect: 'follow',
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
          }
        });

        const finalUrl = response.url;

        if (finalUrl && finalUrl !== inputUrl) {
          await interaction.editReply(`✅ **Echte Ziel-URL gefunden:**\n${finalUrl}`);
        } else {
          await interaction.editReply(`⚠️ Konnte keine automatische Weiterleitung finden.`);
        }
      } catch (error) {
        await interaction.editReply(`❌ Fehler beim Verarbeiten: ${error.message}`);
      }
    }
  },
};

module.exports = { commands };

// ============================================================
// BOT STARTEN
// ============================================================

if (require.main === module) {
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });

  client.once('ready', () => {
    try {
      const links = loadLinks();
      console.log(`💾 ${links.length} gespeicherte Link(s) beim Start geladen.`);
    } catch (err) {
      console.error('❌ Fehler beim Laden der Links beim Start:', err.message);
    }
    console.log(`✅ Bot eingeloggt als ${client.user.tag}`);
  });

  client.on('interactionCreate', async (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    const command = commands[interaction.commandName];
    if (!command) return;

    try {
      await command.execute(interaction);
    } catch (err) {
      console.error(`❌ Fehler bei /${interaction.commandName}:`, err);
      const errorReply = { content: '❌ Unerwarteter Fehler bei der Ausführung.', flags: MessageFlags.Ephemeral };
      if (interaction.replied || interaction.deferred) {
        await interaction.followUp(errorReply).catch(() => {});
      } else {
        await interaction.reply(errorReply).catch(() => {});
      }
    }
  });

  process.on('unhandledRejection', (err) => console.error('Unbehandelter Promise-Fehler:', err));

  client.login(TOKEN);
}


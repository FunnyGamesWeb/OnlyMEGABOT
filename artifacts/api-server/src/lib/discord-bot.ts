import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  EmbedBuilder,
  GatewayIntentBits,
  MessageFlags,
  PermissionsBitField,
  REST,
  Routes,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type GuildMember,
  type StringSelectMenuInteraction,
  type TextChannel,
} from "discord.js";
import { logger } from "./logger";

const linksFile = path.resolve(process.env["LINKS_FILE_PATH"] ?? "data/links.json");

type LinkEntry = {
  link: string;
  name?: string;
  imageUrl?: string;
};
type RawLinkStore = {
  links: Array<string | LinkEntry>;
};

const newCommand = new SlashCommandBuilder()
  .setName("new")
  .setDescription("Speichert einen benannten Link und sendet ihn in den Link-Channel.")
  .addStringOption((option) =>
    option
      .setName("name")
      .setDescription("Der Name, der im Discord angezeigt wird")
      .setRequired(true),
  )
  .addStringOption((option) =>
    option
      .setName("link")
      .setDescription("Der zu speichernde Link, z. B. https://example.com")
      .setRequired(true),
  )
  .addAttachmentOption((option) =>
    option
      .setName("image")
      .setDescription("Optionales Bild zum Link hochladen"),
  );

const allCommand = new SlashCommandBuilder()
  .setName("all")
  .setDescription("Sendet alle gespeicherten Links in den Archiv-Channel.");

const deleteCommand = new SlashCommandBuilder()
  .setName("delete")
  .setDescription("Löscht einen gespeicherten Link aus dem Archiv.")
  .addStringOption((option) =>
    option
      .setName("link")
      .setDescription("Die vollständige URL, die gelöscht werden soll")
      .setRequired(true),
  );

const removeCommand = new SlashCommandBuilder()
  .setName("remove")
  .setDescription("Zeigt alle gespeicherten Links und lässt dich welche auswählen.");

type RemoveSession = {
  selected: Set<number>;
  page: number;
  expiresAt: number;
};

const removeSessions = new Map<string, RemoveSession>();

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function isValidUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

async function loadLinks(): Promise<LinkEntry[]> {
  try {
    const raw = await readFile(linksFile, "utf8");
    const data = JSON.parse(raw) as Partial<RawLinkStore>;
    if (!Array.isArray(data.links)) {
      throw new Error('Expected JSON in the format { "links": string[] }.');
    }
    return data.links.map((entry) => {
      if (typeof entry === "string") return { link: entry };
      if (
        entry &&
        typeof entry === "object" &&
        typeof entry.link === "string" &&
        (entry.imageUrl === undefined || typeof entry.imageUrl === "string")
      ) {
    return entry;
      }
      throw new Error("A stored link has an invalid format.");
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    await saveLinks([]);
    return [];
  }
}

async function saveLinks(links: LinkEntry[]): Promise<void> {
  await mkdir(path.dirname(linksFile), { recursive: true });
  const temporaryFile = `${linksFile}.tmp`;
  await writeFile(temporaryFile, JSON.stringify({ links }, null, 2), "utf8");
  await rename(temporaryFile, linksFile);
}

function createLinkEmbed(entry: LinkEntry): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setTitle(entry.name?.trim() || "Gespeicherter Link")
    .setURL(entry.link)
    .setColor(0x5865f2);

  if (entry.imageUrl) {
    embed.setImage(entry.imageUrl);
  }

  return embed;
}

function buildRemoveMessage(
  links: LinkEntry[],
  userId: string,
  session: RemoveSession,
): {
  content: string;
  components: Array<
    ActionRowBuilder<StringSelectMenuBuilder> | ActionRowBuilder<ButtonBuilder>
  >;
} {
  const pageSize = 25;
  const pageCount = Math.max(1, Math.ceil(links.length / pageSize));
  session.page = Math.max(0, Math.min(session.page, pageCount - 1));
  const startIndex = session.page * pageSize;
  const pageLinks = links.slice(startIndex, startIndex + pageSize);

  const menu = new StringSelectMenuBuilder()
    .setCustomId(`remove-select:${userId}`)
    .setPlaceholder("Links zum Löschen auswählen")
    .setMinValues(0)
    .setMaxValues(Math.max(1, pageLinks.length))
    .addOptions(
      pageLinks.map((entry, offset) => {
        const index = startIndex + offset;
        let hostname = "Link";
        try {
          hostname = new URL(entry.link).hostname;
        } catch {
          // Keep older entries visible even if their URL is malformed.
        }

        return {
          label: `${index + 1}. ${entry.name?.trim() || "Gespeicherter Link"}`.slice(0, 100),
          description: hostname.slice(0, 100),
          value: String(index),
          default: session.selected.has(index),
        };
      }),
    );

  const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`remove-confirm:${userId}`)
      .setLabel(`Löschen (${session.selected.size})`)
      .setStyle(ButtonStyle.Danger)
      .setDisabled(session.selected.size === 0),
    new ButtonBuilder()
      .setCustomId(`remove-cancel:${userId}`)
      .setLabel("Abbrechen")
      .setStyle(ButtonStyle.Secondary),
  );

  if (pageCount > 1) {
    buttons.addComponents(
      new ButtonBuilder()
        .setCustomId(`remove-prev:${userId}`)
        .setLabel("Zurück")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(session.page === 0),
      new ButtonBuilder()
        .setCustomId(`remove-next:${userId}`)
        .setLabel("Weiter")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(session.page === pageCount - 1),
    );
  }

  return {
    content: `Wähle die Links aus, die gelöscht werden sollen.\nAusgewählt: ${session.selected.size}${pageCount > 1 ? ` · Seite ${session.page + 1}/${pageCount}` : ""}`,
    components: [
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu),
      buttons,
    ],
  };
}

async function handleRemoveComponent(
  interaction: ButtonInteraction | StringSelectMenuInteraction,
  allowedRoleId: string,
): Promise<void> {
  if (!interaction.customId.startsWith("remove-")) return;

  const ownerId = interaction.customId.split(":")[1];
  if (ownerId !== interaction.user.id) {
    await interaction.reply({
      content: "Diese Auswahl gehört zu einer anderen Person.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (!hasAllowedRole(interaction.member as GuildMember | null, allowedRoleId)) {
    await interaction.reply({
      content: "Du hast nicht die erforderliche Rolle für diesen Befehl.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const session = removeSessions.get(ownerId);
  if (!session || session.expiresAt < Date.now()) {
    removeSessions.delete(ownerId);
    await interaction.update({
      content: "Diese Auswahl ist abgelaufen. Starte `/remove` erneut.",
      components: [],
    });
    return;
  }
  session.expiresAt = Date.now() + 15 * 60 * 1000;

  const links = await loadLinks();

  if (interaction.isStringSelectMenu()) {
    const pageStart = session.page * 25;
    for (let index = pageStart; index < pageStart + 25; index += 1) {
      session.selected.delete(index);
    }
    for (const value of interaction.values) {
      session.selected.add(Number(value));
    }
    await interaction.update(buildRemoveMessage(links, ownerId, session));
    return;
  }

  if (interaction.customId.startsWith("remove-prev:")) {
    session.page -= 1;
    await interaction.update(buildRemoveMessage(links, ownerId, session));
    return;
  }

  if (interaction.customId.startsWith("remove-next:")) {
    session.page += 1;
    await interaction.update(buildRemoveMessage(links, ownerId, session));
    return;
  }

  if (interaction.customId.startsWith("remove-cancel:")) {
    removeSessions.delete(ownerId);
    await interaction.update({
      content: "Löschen abgebrochen.",
      components: [],
    });
    return;
  }

  if (interaction.customId.startsWith("remove-confirm:")) {
    if (session.selected.size === 0) {
      await interaction.update(buildRemoveMessage(links, ownerId, session));
      return;
    }

    const selectedIndexes = new Set(
      [...session.selected].filter((index) => index >= 0 && index < links.length),
    );
    const remainingLinks = links.filter((_, index) => !selectedIndexes.has(index));
    await saveLinks(remainingLinks);
    removeSessions.delete(ownerId);
    await interaction.update({
      content: `${selectedIndexes.size} Link${selectedIndexes.size === 1 ? "" : "s"} gelöscht. Verbleibend: ${remainingLinks.length}.`,
      components: [],
    });
  }
}

function hasAllowedRole(member: GuildMember | null, allowedRoleId: string): boolean {
  return Boolean(member?.roles.cache.has(allowedRoleId));
}

async function replyError(interaction: ChatInputCommandInteraction, content: string): Promise<void> {
  const response = { content, flags: 64 as const };
  if (interaction.replied || interaction.deferred) {
    await interaction.followUp(response);
  } else {
    await interaction.reply(response);
  }
}

async function getTargetChannel(
  client: Client,
  interaction: ChatInputCommandInteraction,
  linkChannelId: string,
): Promise<TextChannel | null> {
  const channel = await client.channels.fetch(linkChannelId).catch(() => null);
  if (!channel) {
    await replyError(interaction, "Der konfigurierte Ziel-Channel wurde nicht gefunden.");
    return null;
  }

  if (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement) {
    await replyError(interaction, "Der konfigurierte Ziel-Channel ist kein Text-Channel.");
    return null;
  }

  const botMember = channel.guild.members.me;
  if (!botMember) {
    await replyError(interaction, "Ich konnte meine Server-Berechtigungen nicht prüfen.");
    return null;
  }

  const permissions = channel.permissionsFor(botMember);
  if (!permissions?.has(PermissionsBitField.Flags.SendMessages)) {
    await replyError(interaction, `Ich darf nicht in <#${linkChannelId}> schreiben.`);
    return null;
  }

  return channel as TextChannel;
}

async function deployCommands(token: string, clientId: string, guildId: string): Promise<void> {
  const rest = new REST({ version: "10" }).setToken(token);
  await rest.put(Routes.applicationGuildCommands(clientId, guildId), {
    body: [
      newCommand.toJSON(),
      allCommand.toJSON(),
      deleteCommand.toJSON(),
      removeCommand.toJSON(),
    ],
  });
  logger.info({ guildId }, "Discord slash commands registered");
}

export async function startDiscordBot(): Promise<void> {
  const token = requiredEnv("DISCORD_TOKEN");
  const clientId = requiredEnv("CLIENT_ID");
  const guildId = requiredEnv("GUILD_ID");
  const newLinkChannelId = requiredEnv("LINK_CHANNEL_ID");
  const allLinkChannelId = requiredEnv("ALL_LINK_CHANNEL_ID");
  const allowedRoleId = requiredEnv("ALLOWED_ROLE_ID");

  const client = new Client({ intents: [GatewayIntentBits.Guilds] });

  client.once("clientReady", () => {
    logger.info({ botUser: client.user?.tag }, "Discord bot logged in");
  });

  client.on("interactionCreate", async (interaction) => {
    if (interaction.isButton() || interaction.isStringSelectMenu()) {
      await handleRemoveComponent(interaction, allowedRoleId).catch((error) => {
        logger.error({ err: error }, "Remove interaction failed");
      });
      return;
    }

    if (!interaction.isChatInputCommand()) return;
    if (
      interaction.commandName !== "new" &&
      interaction.commandName !== "all" &&
      interaction.commandName !== "delete" &&
      interaction.commandName !== "remove"
    ) {
      return;
    }

    try {
      if (!hasAllowedRole(interaction.member as GuildMember | null, allowedRoleId)) {
        await replyError(interaction, "Du hast nicht die erforderliche Rolle für diesen Befehl.");
        return;
      }

      if (interaction.commandName === "new") {
        const name = interaction.options.getString("name", true).trim();
        const link = interaction.options.getString("link", true).trim();
        if (!name) {
          await replyError(interaction, "Bitte gib einen Namen für den Link ein.");
          return;
        }
        if (!isValidUrl(link)) {
          await replyError(interaction, `"${link}" ist kein gültiger HTTP- oder HTTPS-Link.`);
          return;
        }

        const image = interaction.options.getAttachment("image");
        if (image && image.contentType && !image.contentType.startsWith("image/")) {
          await replyError(interaction, "Bitte lade bei `image` nur eine Bilddatei hoch.");
          return;
        }

        const targetChannel = await getTargetChannel(client, interaction, newLinkChannelId);
        if (!targetChannel) return;

        const links = await loadLinks();
        const entry = { name, link, imageUrl: image?.url };
        links.push(entry);
        await saveLinks(links);
        await targetChannel.send({
          embeds: [createLinkEmbed(entry)],
        });
        await interaction.reply({
          content: `"${name}"${image ? " mit Bild" : ""} gespeichert und in <#${newLinkChannelId}> gesendet. Insgesamt: ${links.length}.`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      if (interaction.commandName === "delete") {
        const link = interaction.options.getString("link", true).trim();
        const links = await loadLinks();
        const remainingLinks = links.filter((entry) => entry.link !== link);
        const deletedCount = links.length - remainingLinks.length;

        if (deletedCount === 0) {
          await replyError(interaction, "Dieser Link ist nicht im Archiv gespeichert.");
          return;
        }

        await saveLinks(remainingLinks);
        await interaction.reply({
          content: `Link gelöscht. Entfernte Vorkommen: ${deletedCount}. Verbleibende Links: ${remainingLinks.length}.`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      if (interaction.commandName === "remove") {
        const links = await loadLinks();
        if (links.length === 0) {
          await replyError(interaction, "Es sind noch keine Links gespeichert.");
          return;
        }

        const session: RemoveSession = {
          selected: new Set<number>(),
          page: 0,
          expiresAt: Date.now() + 15 * 60 * 1000,
        };
        removeSessions.set(interaction.user.id, session);
        await interaction.reply({
          ...buildRemoveMessage(links, interaction.user.id, session),
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const links = await loadLinks();
      if (links.length === 0) {
        await replyError(interaction, "Es sind noch keine Links gespeichert. Füge welche mit `/new` hinzu.");
        return;
      }

      const targetChannel = await getTargetChannel(client, interaction, allLinkChannelId);
      if (!targetChannel) return;

      for (let index = 0; index < links.length; index += 10) {
        const chunk = links.slice(index, index + 10);
        await targetChannel.send({
          embeds: chunk.map(createLinkEmbed),
        });
      }
      await interaction.reply({
        content: `Alle ${links.length} gespeicherten Links wurden in <#${allLinkChannelId}> gesendet.`,
        flags: MessageFlags.Ephemeral,
      });
    } catch (error) {
      logger.error({ err: error, command: interaction.commandName }, "Discord command failed");
      await replyError(interaction, "Beim Ausführen des Befehls ist ein unerwarteter Fehler aufgetreten.").catch(() => undefined);
    }
  });

  try {
    await deployCommands(token, clientId, guildId);
  } catch (error) {
    logger.warn(
      {
        err: error,
        guildId,
        inviteUrl: `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(clientId)}&scope=bot%20applications.commands&permissions=3072`,
      },
      "Could not register Discord slash commands. Invite the bot to the configured server with bot and applications.commands scopes, then restart.",
    );
  }
  await client.login(token);
}
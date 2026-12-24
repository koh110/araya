export type CommandRequest = {
  interactionId: string
  commandName: string
  userId: string
  guildId: string | null
  channelId: string | null
  subcommandGroup: string | null
  subcommand: string
  options: Record<string, string | number | boolean | undefined>
}

// command reply の embed。description はコードブロック（等幅）の本文。上限は 4096 字（Discord embed の上限に合わせる）
export type CommandEmbed = { title: string; description: string }
export const EMBED_DESCRIPTION_MAX_CHARS = 4096

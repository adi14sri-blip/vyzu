/**
 * Discord application command definitions. Kept dependency-free so the
 * registration script and unit tests can import them without loading server
 * environment configuration.
 */
export interface DiscordCommandOption {
  type: number;
  name: string;
  description: string;
  required?: boolean;
  min_length?: number;
  max_length?: number;
}

export interface DiscordApplicationCommand {
  type: number;
  name: string;
  description: string;
  options?: DiscordCommandOption[];
}

export const DISCORD_COMMANDS: DiscordApplicationCommand[] = [
  {
    type: 1,
    name: "vyzu-status",
    description: "Show Vyzu API status, uptime, and the link to open Vyzu."
  },
  {
    type: 1,
    name: "vyzu-latest",
    description: "Show the latest 3 public posts from the Vyzu community."
  },
  {
    type: 1,
    name: "vyzu-share",
    description: "Share a short message (up to 280 characters) to the Vyzu community.",
    options: [
      {
        type: 3,
        name: "text",
        description: "Message to share on Vyzu (1–280 characters).",
        required: true,
        min_length: 1,
        max_length: 280
      }
    ]
  }
];

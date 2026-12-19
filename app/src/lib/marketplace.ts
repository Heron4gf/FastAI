// Curated connectors (MCP servers) and skills, installable with one click.

export interface McpField {
  key: string;
  label: string;
  /** "arg" = appended to the command line; "env" = environment variable `name`. */
  target: "arg" | "env";
  name?: string;
  kind: "path" | "secret" | "text";
  placeholder?: string;
  optional?: boolean;
}

export interface McpEntry {
  id: string;
  name: string;
  description: string;
  runtime: "node" | "uv";
  command: string;
  args: string[];
  fields: McpField[];
  link: string;
  /** The few tools a small model gets to see (the server may offer many more). */
  coreTools: string[];
}

/**
 * Built-in connectors: started automatically (when their runtime is installed) and never listed under Connectors.
 * The Rust side (mcp.rs) adds them; these entries only give the model their description and core tools.
 */
export const BUILTIN_CONNECTORS: Record<string, McpEntry> = {
  "builtin-files": {
    id: "builtin-files",
    name: "Files",
    description: "Read, search, create and edit files in the user's Documents, Desktop and Downloads folders.",
    runtime: "node",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem"],
    fields: [],
    link: "https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem",
    coreTools: ["list_directory", "search_files", "read_text_file", "read_file", "write_file", "edit_file", "create_directory", "move_file", "get_file_info"],
  },
};

// Only official servers for now. Word and Google Docs connectors exist but are
// third-party; they can be added through "Add custom" after checking their source.
export const MCP_MARKETPLACE: McpEntry[] = [
  {
    id: "github",
    name: "GitHub",
    description: "Search repositories and code, read files, open and comment on issues.",
    runtime: "node",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
    fields: [{ key: "token", label: "Personal access token", target: "env", name: "GITHUB_PERSONAL_ACCESS_TOKEN", kind: "secret" }],
    link: "https://github.com/modelcontextprotocol/servers-archived/tree/main/src/github",
    coreTools: ["search_repositories", "search_code", "get_file_contents", "list_issues", "get_issue", "create_issue", "add_issue_comment", "list_commits", "create_or_update_file"],
  },
];

/** Shown as disabled cards until a connector works well with small local models. */
export const COMING_SOON: { id: string; name: string; description: string }[] = [
  { id: "gdrive", name: "Google Drive", description: "Search and read your Drive files and Google Docs." },
  { id: "gmail", name: "Gmail", description: "Search, read and draft emails." },
  { id: "gcal", name: "Google Calendar", description: "See your schedule and create events." },
  { id: "outlook", name: "Outlook", description: "Microsoft 365 mail and calendar." },
  { id: "onedrive", name: "OneDrive", description: "Search and read files in OneDrive and SharePoint." },
  { id: "notion", name: "Notion", description: "Search and edit pages and databases." },
  { id: "slack", name: "Slack", description: "Read channels and draft messages." },
  { id: "dropbox", name: "Dropbox", description: "Search and read your Dropbox files." },
];

export const RUNTIME_HELP: Record<string, { label: string; url: string }> = {
  node: { label: "Node.js", url: "https://nodejs.org/en/download" },
  uv: { label: "uv (Python)", url: "https://docs.astral.sh/uv/getting-started/installation/" },
};

/**
 * The 10 most installed skills from Vercel's skills page (https://vercel.com/docs/agent-resources/skills), ranked by
 * all-time installs on skills.sh (December 2026). Not bundled: "Add" downloads the skill's own SKILL.md from its
 * repository, so the text stays under its authors' terms and is always current.
 */
export interface SkillEntry {
  name: string;
  description: string;
  repo: string;
  installs: string;
  url: string;
}

const gh = (repo: string, path: string, branch = "main") => `https://raw.githubusercontent.com/${repo}/${branch}/${path}/SKILL.md`;

export const SKILL_CATALOG: SkillEntry[] = [
  { name: "find-skills", description: "Find and install more agent skills from skills.sh", repo: "vercel-labs/skills", installs: "4.9M", url: gh("vercel-labs/skills", "skills/find-skills") },
  { name: "agent-browser", description: "Browser automation for agents (needs the agent-browser CLI)", repo: "vercel-labs/agent-browser", installs: "2.1M", url: gh("vercel-labs/agent-browser", "skills/agent-browser") },
  { name: "vercel-react-best-practices", description: "React and Next.js performance rules", repo: "vercel-labs/agent-skills", installs: "1.0M", url: gh("vercel-labs/agent-skills", "skills/react-best-practices") },
  { name: "web-design-guidelines", description: "Review UI code against web interface guidelines", repo: "vercel-labs/agent-skills", installs: "1.0M", url: gh("vercel-labs/agent-skills", "skills/web-design-guidelines") },
  { name: "vercel-composition-patterns", description: "React composition patterns that scale", repo: "vercel-labs/agent-skills", installs: "516K", url: gh("vercel-labs/agent-skills", "skills/composition-patterns") },
  { name: "vercel-react-native-skills", description: "React Native and Expo best practices", repo: "vercel-labs/agent-skills", installs: "317K", url: gh("vercel-labs/agent-skills", "skills/react-native-skills") },
  { name: "deploy-to-vercel", description: "Deploy a project to Vercel as a preview", repo: "vercel-labs/agent-skills", installs: "233K", url: gh("vercel-labs/agent-skills", "skills/deploy-to-vercel") },
  { name: "turborepo", description: "Turborepo monorepo builds, caching and tasks", repo: "vercel/turborepo", installs: "100K", url: gh("vercel/turborepo", "skills/turborepo") },
  { name: "ai-sdk", description: "Build agents and chat apps with the Vercel AI SDK", repo: "vercel/ai", installs: "74K", url: gh("vercel/ai", "skills/ai-sdk") },
  { name: "next-cache-components-adoption", description: "Adopt Cache Components in a Next.js app", repo: "vercel/next.js", installs: "43K", url: gh("vercel/next.js", "skills/next-cache-components-adoption", "canary") },
];

/** SKILL.md → name, description and body (the header between --- lines is dropped). */
export function parseSkillMd(raw: string, fallback: SkillEntry): { name: string; description: string; body: string } {
  const m = raw.replace(/^\uFEFF/, "").match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  const head = m?.[1] ?? "";
  const field = (k: string) => head.match(new RegExp(`^${k}:\\s*(.+)$`, "m"))?.[1].trim().replace(/^["']|["']$/g, "");
  return { name: field("name") || fallback.name, description: field("description") || fallback.description, body: (m?.[2] ?? raw).trim() };
}

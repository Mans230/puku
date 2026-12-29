import {
  BOT_CONNECTOR_CATALOG,
  type BotConnectorCatalogEntry,
  type BotConnectorDriverId,
} from "@t3tools/tasks-contracts/v1";
import { useGT } from "gt-react";
import {
  ChevronRightIcon,
  MessageCircleIcon,
  NotebookTextIcon,
  SendIcon,
  ServerIcon,
  SlackIcon,
  WebhookIcon,
} from "lucide-react";
import { useRef, useState } from "react";

import {
  GitHubIcon,
  GoogleIcon,
  JiraIcon,
  LinearIcon,
} from "../../../../../apps/web/src/components/Icons.tsx";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../../../../apps/web/src/components/ui/dialog.tsx";
import { Input } from "../../../../../apps/web/src/components/ui/input.tsx";

const icons = {
  slack: SlackIcon,
  discord: MessageCircleIcon,
  telegram: SendIcon,
  github: GitHubIcon,
  linear: LinearIcon,
  jira: JiraIcon,
  notion: NotebookTextIcon,
  google: GoogleIcon,
  "custom-http": WebhookIcon,
  "custom-mcp": ServerIcon,
} satisfies Record<BotConnectorDriverId, unknown>;

export function ConnectorIcon({ driver }: { readonly driver: BotConnectorDriverId }) {
  const Icon = icons[driver];
  return (
    <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-background/70">
      <Icon aria-hidden className="size-4.5" />
    </span>
  );
}

export function connectorName(driver: BotConnectorCatalogEntry, gt: ReturnType<typeof useGT>) {
  switch (driver.id) {
    case "google":
      return "Google Workspace";
    case "custom-http":
      return gt`Custom HTTP / Webhook`;
    case "custom-mcp":
      return gt`Custom MCP Server`;
    default:
      return driver.name;
  }
}

export function ConnectionCatalog({
  onChoose,
  onClose,
}: {
  readonly onChoose: (driver: BotConnectorCatalogEntry) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const descriptions = {
    slack: gt`Read channels and send messages as a Slack bot.`,
    discord: gt`Connect a bot to Discord servers and channels.`,
    telegram: gt`Receive and send messages in Telegram chats.`,
    github: gt`Work with repositories, issues and pull requests.`,
    linear: gt`Manage issues and projects for selected teams.`,
    jira: gt`Read and update issues on an Atlassian site.`,
    notion: gt`Find and edit pages and databases.`,
    google: gt`Use Gmail, Calendar and Drive with a separate account.`,
    "custom-http": gt`Call an HTTP API or send a webhook using actions you define.`,
    "custom-mcp": gt`Connect tools over stdio, HTTP or SSE.`,
  };
  const filter = query.trim().toLocaleLowerCase();
  const matches = BOT_CONNECTOR_CATALOG.filter((entry) =>
    [entry.id, connectorName(entry, gt), descriptions[entry.id]].some((text) =>
      text.toLocaleLowerCase().includes(filter),
    ),
  );
  const groups = [
    { title: gt`Messaging & Apps`, entries: matches.filter((entry) => entry.kind === "app") },
    { title: gt`Custom & MCP`, entries: matches.filter((entry) => entry.kind !== "app") },
  ];

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup initialFocus={search}>
        <DialogHeader>
          <DialogTitle>{gt`Connect an app or MCP server`}</DialogTitle>
          <DialogDescription>{gt`Only this bot can use the connection.`}</DialogDescription>
          <Input
            ref={search}
            type="search"
            aria-label={gt`Search connectors`}
            placeholder={gt`Search connectors`}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </DialogHeader>
        <DialogPanel>
          {groups.map(
            ({ title, entries }) =>
              entries.length > 0 && (
                <section key={title} className="space-y-1">
                  <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
                  {entries.map((driver) => (
                    <button
                      key={driver.id}
                      type="button"
                      className="-mx-2 flex w-[calc(100%+1rem)] items-center gap-3 rounded-lg p-2 text-start hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                      onClick={() => onChoose(driver)}
                    >
                      <ConnectorIcon driver={driver.id} />
                      <span className="min-w-0 flex-1">
                        <span className="block text-sm font-medium">
                          {connectorName(driver, gt)}
                        </span>
                        <span className="block text-xs text-muted-foreground">
                          {descriptions[driver.id]}
                        </span>
                      </span>
                      <ChevronRightIcon
                        aria-hidden
                        className="size-4 shrink-0 text-muted-foreground"
                      />
                    </button>
                  ))}
                </section>
              ),
          )}
          {!matches.length && (
            <p
              role="status"
              className="text-sm text-muted-foreground"
            >{gt`No matching connectors. Try another name.`}</p>
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

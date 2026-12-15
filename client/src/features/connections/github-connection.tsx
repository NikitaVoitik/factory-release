import { GitFork } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import type { GitHubConnection } from "@/server/github";

export function GitHubConnectionCard(props: { connection: GitHubConnection; failed: boolean }) {
  const connection = props.connection;

  const labels = {
    unconfigured: "GitHub App setup required",
    unavailable: "Unable to verify",
    "not-installed": "Not connected",
    suspended: "Suspended",
    connected: "Connected",
  };

  return (
    <Card>
      <CardHeader>
        <span className="mb-2 flex size-9 items-center justify-center bg-muted text-muted-foreground">
          <GitFork className="size-4" />
        </span>
        <CardTitle>
          <h2 className="text-sm font-semibold">GitHub</h2>
        </CardTitle>
        <CardAction>
          <Badge variant="outline">{labels[connection.status]}</Badge>
        </CardAction>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p>Every workspace user can connect GitHub for Factory.</p>
        <p className="text-muted-foreground">
          One shared organization connection. GitHub controls who can install or configure the app.
          PR publishing is unchanged in this release.
        </p>
        {props.failed && (
          <p role="alert" className="text-destructive">
            GitHub connection could not be verified. Return here and try connecting again.
          </p>
        )}
        {connection.status === "unconfigured" && (
          <p>Configure the GitHub App ID and private key on the Factory server to enable setup.</p>
        )}
        {connection.status === "unavailable" && (
          <p role="alert">
            GitHub status is unavailable. Check server configuration or refresh to retry.
          </p>
        )}
        {connection.status === "not-installed" && (
          <p>Install {connection.name} in the GitHub organization.</p>
        )}
        {connection.status === "suspended" && <p>{connection.name} is suspended on GitHub.</p>}
        {connection.status === "connected" && (
          <>
            <p>
              {connection.name} · Installation {connection.installationId}
            </p>
            <p>
              Repository access:{" "}
              {connection.repositorySelection === "all"
                ? "All repositories"
                : "Selected repositories"}{" "}
              ({connection.repositories.length})
            </p>
            {connection.repositories.length > 0 ? (
              <ul
                aria-label="GitHub repository access"
                className="max-h-48 overflow-auto break-all pl-4 list-disc"
              >
                {connection.repositories.map((repository) => (
                  <li key={repository}>{repository}</li>
                ))}
              </ul>
            ) : (
              <p>No repositories are accessible.</p>
            )}
            <p>
              {connection.canPublish
                ? "Contents and pull request write permissions granted."
                : "Publication permissions missing: grant Contents and Pull requests read/write in GitHub."}
            </p>
          </>
        )}
      </CardContent>
      <CardFooter>
        {"manageUrl" in connection ? (
          <a
            className={buttonVariants({ variant: "outline" })}
            href={connection.manageUrl}
            referrerPolicy="no-referrer"
          >
            Configure GitHub access
          </a>
        ) : (
          <form action="/auth/github/start" method="post">
            <Button type="submit" disabled={connection.status !== "not-installed"}>
              Connect GitHub
            </Button>
          </form>
        )}
      </CardFooter>
    </Card>
  );
}

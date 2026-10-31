import { redirect } from "next/navigation";
import { ConnectionsView } from "@/features/connections/connections-view";
import { operatorSession } from "@/server/auth";
import { loadGitHubConnection } from "@/server/github";

export default async function ConnectionsPage(props: {
  searchParams: Promise<{ github?: string }>;
}) {
  const session = await operatorSession();

  if (!session) {
    redirect("/login");
  }

  const [github, query] = await Promise.all([loadGitHubConnection(), props.searchParams]);

  return (
    <ConnectionsView
      user={{ name: session.name, email: session.email }}
      github={github}
      githubFailed={query.github === "failed"}
    />
  );
}

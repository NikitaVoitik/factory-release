import { redirect } from "next/navigation";
import { ConnectionsView } from "@/features/connections/connections-view";
import { operatorSession } from "@/server/auth";

export default async function ConnectionsPage() {
  const session = await operatorSession();

  if (!session) {
    redirect("/login");
  }

  return <ConnectionsView user={{ name: session.name, email: session.email }} />;
}

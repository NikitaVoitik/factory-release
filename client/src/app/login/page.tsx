import { redirect } from "next/navigation";
import { LoginCard } from "@/features/auth/login-card";
import { authConfigured, operatorSession } from "@/server/auth";

export const dynamic = "force-dynamic";

export default async function LoginPage(props: { searchParams: Promise<{ error?: string }> }) {
  if (await operatorSession()) {
    redirect("/");
  }

  const params = await props.searchParams;

  return <LoginCard configured={authConfigured()} error={params.error} />;
}

import { AlertTriangle, ArrowUpRight, ShieldCheck, Workflow } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

function GoogleMark() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" data-icon="inline-start">
      <path
        fill="currentColor"
        d="M21.6 12.23c0-.71-.06-1.39-.18-2.05H12v3.88h5.38a4.6 4.6 0 0 1-2 3.02v2.51h3.24c1.89-1.74 2.98-4.3 2.98-7.36ZM12 22c2.7 0 4.96-.9 6.62-2.41l-3.24-2.51c-.9.6-2.05.97-3.38.97-2.61 0-4.83-1.76-5.62-4.13H3.04v2.59A10 10 0 0 0 12 22ZM6.38 13.92A6 6 0 0 1 6.07 12c0-.67.11-1.32.31-1.92V7.49H3.04A10 10 0 0 0 2 12c0 1.61.38 3.14 1.04 4.51l3.34-2.59ZM12 5.95c1.47 0 2.78.51 3.82 1.51l2.87-2.87A9.6 9.6 0 0 0 12 2a10 10 0 0 0-8.96 5.49l3.34 2.59C7.17 7.71 9.39 5.95 12 5.95Z"
      />
    </svg>
  );
}

export function LoginCard(props: { configured: boolean; error?: string }) {
  return (
    <main className="flex min-h-svh flex-col items-center justify-center gap-6 bg-background p-6">
      <div className="flex items-center gap-2 font-heading text-sm font-bold tracking-wider uppercase">
        <span className="flex size-7 items-center justify-center bg-primary text-primary-foreground">
          <Workflow className="size-4" />
        </span>
        Factory
        <span className="font-sans font-normal tracking-normal text-muted-foreground normal-case">
          · control panel
        </span>
      </div>
      <Card className="w-full max-w-sm">
        <CardHeader className="text-center">
          <CardTitle>
            <h1 className="font-heading text-lg font-bold tracking-wide uppercase">
              Sign in to Factory
            </h1>
          </CardTitle>
          <CardDescription>
            One place to follow your agents, inspect their work, and keep the queue moving.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {props.error && (
            <Alert className="border-warning/30 bg-warning/10 text-warning">
              <AlertTriangle />
              <AlertDescription className="text-current/80">
                {props.error === "configuration"
                  ? "Google sign-in needs to be configured before this console can be used."
                  : "Access is limited to verified Google Workspace accounts on the configured domain. Please choose your work account."}
              </AlertDescription>
            </Alert>
          )}
          {props.configured ? (
            <form method="get" action="/auth/sign-in">
              <Button type="submit" size="lg" className="w-full">
                <GoogleMark />
                Continue with Google
                <ArrowUpRight data-icon="inline-end" />
              </Button>
            </form>
          ) : (
            <Button size="lg" className="w-full" disabled>
              <GoogleMark />
              Continue with Google
            </Button>
          )}
          {!props.configured && (
            <p className="text-center text-muted-foreground">
              Your operator needs to configure Google sign-in and connect the Factory backend. See
              the client setup guide.
            </p>
          )}
        </CardContent>
        <CardFooter className="justify-center gap-2 text-muted-foreground">
          <ShieldCheck className="size-3.5" />
          For the configured workspace
        </CardFooter>
      </Card>
      <p className="text-xs text-muted-foreground">Your agents. Their work. All in view.</p>
    </main>
  );
}

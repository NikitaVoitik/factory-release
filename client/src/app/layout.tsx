import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";
import "@fontsource-variable/geist";
import "@fontsource-variable/jetbrains-mono";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";

export const metadata: Metadata = {
  title: "Factory",
  description: "Factory console",
};

export default function RootLayout(props: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="en">
      <body>
        <TooltipProvider>{props.children}</TooltipProvider>
        <Toaster position="bottom-right" />
      </body>
    </html>
  );
}

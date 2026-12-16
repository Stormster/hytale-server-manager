import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider } from "next-themes";
import React from "react";
import ReactDOM from "react-dom/client";
import { AppLifecycleProvider } from "@/components/AppLifecycleProvider";
import { AppUpdateProvider } from "@/components/AppUpdateProvider";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { installExternalLinkHandler } from "@/lib/openUrl";
import App from "./App";
import "./index.css";

// Before the first render: external links must not reach the shell plugin's click script.
installExternalLinkHandler();

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 2,
      refetchOnWindowFocus: false,
    },
  },
});

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <ThemeProvider attribute="class" defaultTheme="dark" enableSystem={false} forcedTheme="dark">
        <TooltipProvider delayDuration={300}>
          <AppLifecycleProvider>
            <AppUpdateProvider>
              {/* Inside the providers so the quit/update guard and its dialogs keep working
                  even if the UI below throws. */}
              <ErrorBoundary scope="app">
                <App />
              </ErrorBoundary>
            </AppUpdateProvider>
          </AppLifecycleProvider>
        </TooltipProvider>
        <Toaster />
      </ThemeProvider>
    </QueryClientProvider>
  </React.StrictMode>,
);

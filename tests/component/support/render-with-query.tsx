import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, type RenderOptions } from "@testing-library/react";
import * as React from "react";
import { TooltipProvider } from "@/components/ui/tooltip";

/**
 * Fresh Query client per check: no retries (a failing stub must surface as
 * an error state, not a silent retry), no cross-check cache.
 */
export function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: 0,
        gcTime: Infinity,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
      mutations: {
        retry: false,
      },
    },
  });
}

/**
 * Renders under the app's client providers. They go in as the `wrapper`, so
 * `rerender(<Page />)` keeps the same tree and the page does not remount.
 */
export function renderWithQuery(ui: React.ReactElement, options?: RenderOptions) {
  const client = createTestQueryClient();
  function Wrapper({ children }: { children: React.ReactNode }) {
    return (
      <QueryClientProvider client={client}>
        <TooltipProvider delayDuration={0}>{children}</TooltipProvider>
      </QueryClientProvider>
    );
  }
  const result = render(ui, { ...options, wrapper: Wrapper });
  return { client, ...result };
}

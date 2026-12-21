import { Link } from "react-router-dom";
import type { ReactNode } from "react";
import type { DevtoolsSource } from "@homeostate/tool-devtools";
import type { WebsocketProvider } from "y-websocket";
import { Card, CardContent } from "@/components/ui/card";
import { apps, type DemoMeta } from "../../demos";
import { TODO_ROOM } from "../../sync";
import { DemoLayout } from "../DemoLayout";
import { InlineCode } from "../InlineCode";

interface TodoDemoLayoutProps {
  demo: DemoMeta;
  provider: WebsocketProvider;
  devtools: DevtoolsSource;
  children: ReactNode;
}

/** The page around one store's todo list, leading back to the other stores. */
export function TodoDemoLayout({
  demo,
  provider,
  devtools,
  children,
}: TodoDemoLayoutProps) {
  return (
    <DemoLayout
      demo={demo}
      provider={provider}
      devtools={devtools}
      back={{ to: apps.todo.path, label: "All stores" }}
      footer={
        <>
          Every store joins the room <InlineCode>{TODO_ROOM}</InlineCode>. Open
          another store or a second tab to watch changes propagate.
        </>
      }
    >
      <Card role="region" aria-label={`${demo.name} todo list`}>
        <CardContent className="space-y-6 sm:px-6 sm:py-2">
          <details className="rounded-lg border bg-muted/40 px-4 py-3 text-sm">
            <summary className="cursor-pointer font-medium">
              Try an offline merge
            </summary>
            <ol className="mt-3 list-decimal space-y-2 pl-5 text-muted-foreground">
              <li>
                <Link
                  className="underline"
                  to={demo.path}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Open a second tab
                </Link>
                . Wait for both to show <strong>Synced</strong>. Add a todo and
                check that it appears in both.
              </li>
              <li>
                Choose <strong>Go offline</strong> here and rename the todo. In
                the other tab, mark it complete.
              </li>
              <li>
                Choose <strong>Go online</strong> here. Both tabs should show
                the new title and a check mark. Open{" "}
                <strong>Inspect state</strong> to compare the store and
                document.
              </li>
            </ol>
          </details>
          {children}
        </CardContent>
      </Card>
    </DemoLayout>
  );
}

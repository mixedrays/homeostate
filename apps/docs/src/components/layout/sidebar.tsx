import { ChevronRightIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Link, useLocation } from "react-router";
import { cn } from "cn";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import type { NavLink, NavPackage, NavSection } from "@/content/types.ts";
import { llmLinks } from "@/site.config.ts";

const linkClass =
  "block rounded-md px-2 py-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground";

function NavList({
  links,
  pathname,
  onNavigate,
  className,
  children,
}: {
  links: NavLink[];
  pathname: string;
  onNavigate?: () => void;
  className?: string;
  /** Extra `<li>`s after the links. */
  children?: ReactNode;
}) {
  return (
    <ul className={cn("flex flex-col gap-0.5", className)}>
      {links.map((link) => {
        const active = link.path === pathname;
        return (
          <li key={link.path}>
            <Link
              to={link.path}
              prefetch="intent"
              onClick={onNavigate}
              aria-current={active ? "page" : undefined}
              className={cn(
                linkClass,
                active && "bg-muted font-medium text-foreground",
              )}
            >
              {link.label}
            </Link>
          </li>
        );
      })}
      {children}
    </ul>
  );
}

function PackageItem({
  pkg,
  pathname,
  onNavigate,
}: {
  pkg: NavPackage;
  pathname: string;
  onNavigate?: () => void;
}) {
  const active = pkg.links.some((link) => link.path === pathname);
  const [open, setOpen] = useState(active);

  useEffect(() => {
    if (active) setOpen(true);
  }, [active]);

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger
        className={cn(
          "group/trigger flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left transition-colors hover:bg-muted",
          active
            ? "text-foreground"
            : "text-muted-foreground hover:text-foreground",
        )}
      >
        <span>{pkg.label}</span>
        <ChevronRightIcon className="size-3.5 transition-transform group-data-panel-open/trigger:rotate-90" />
      </CollapsibleTrigger>
      {/* Mounted while closed, so every page's HTML links to every other page for crawlers. */}
      <CollapsibleContent keepMounted>
        <NavList
          links={pkg.links}
          pathname={pathname}
          onNavigate={onNavigate}
          className="ml-3 border-l py-0.5 pl-2"
        />
      </CollapsibleContent>
    </Collapsible>
  );
}

export function Sidebar({
  nav,
  onNavigate,
}: {
  nav: NavSection[];
  onNavigate?: () => void;
}) {
  const { pathname } = useLocation();
  return (
    <nav aria-label="Documentation" className="flex flex-col gap-6 text-sm">
      {nav.map((section) => (
        <div key={section.id}>
          <h2 className="mb-1.5 px-2 text-xs font-medium tracking-wide text-muted-foreground/80 uppercase">
            {section.title}
          </h2>
          {(section.links.length > 0 || section.id === "guides") && (
            <NavList
              links={section.links}
              pathname={pathname}
              onNavigate={onNavigate}
            >
              {/* Resource routes, not router pages: a <Link> would 404. */}
              {section.id === "guides" &&
                llmLinks.map((link) => (
                  <li key={link.href}>
                    <a
                      href={link.href}
                      onClick={onNavigate}
                      className={linkClass}
                    >
                      {link.label}
                    </a>
                  </li>
                ))}
            </NavList>
          )}
          {section.packages.length > 0 && (
            <div className="flex flex-col gap-0.5">
              {section.packages.map((pkg) => (
                <PackageItem
                  key={pkg.slug}
                  pkg={pkg}
                  pathname={pathname}
                  onNavigate={onNavigate}
                />
              ))}
            </div>
          )}
        </div>
      ))}
    </nav>
  );
}

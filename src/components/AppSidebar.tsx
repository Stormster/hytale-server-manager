import {
  Archive,
  Download,
  FileText,
  FlaskConical,
  Globe,
  LayoutDashboard,
  Package,
  Shield,
  SlidersHorizontal,
  Terminal,
} from "lucide-react";
import { AppFooter } from "@/components/AppFooter";
import { InstanceSwitcher } from "@/components/InstanceSwitcher";
import { cn } from "@/lib/utils";

export type ViewName =
  | "dashboard"
  | "server"
  | "updates"
  | "backups"
  | "mods"
  | "config"
  | "port-forwarding"
  | "experimental"
  | "remote"
  | "settings";

/** Display name of each view (sidebar labels, error panels). */
export const VIEW_LABELS: Record<ViewName, string> = {
  dashboard: "Dashboard",
  server: "Console",
  updates: "Updates",
  backups: "Backups",
  mods: "Mods",
  config: "Configuration",
  "port-forwarding": "Port Forwarding",
  experimental: "Experimental",
  remote: "Remote",
  settings: "Settings",
};

interface NavItem {
  name: ViewName;
  icon: React.ComponentType<{ className?: string; "aria-hidden"?: boolean | "true" }>;
}

interface NavGroup {
  label: string;
  items: NavItem[];
}

const topNav: NavGroup[] = [
  {
    label: "Operate",
    items: [
      { name: "dashboard", icon: LayoutDashboard },
      { name: "server", icon: Terminal },
      { name: "updates", icon: Download },
      { name: "backups", icon: Archive },
    ],
  },
  {
    label: "Configure",
    items: [
      { name: "mods", icon: Package },
      { name: "config", icon: FileText },
      { name: "port-forwarding", icon: Shield },
    ],
  },
];

const bottomNav: NavItem[] = [
  { name: "remote", icon: Globe },
  { name: "experimental", icon: FlaskConical },
  { name: "settings", icon: SlidersHorizontal },
];

interface AppSidebarProps {
  active: ViewName;
  onNavigate: (view: ViewName) => void;
  onAddServer: () => void;
  onImportServer: () => void;
  onManageInstances: () => void;
  onBeforeInstanceChange?: () => boolean;
  /** When > 0, show a count badge on the Updates nav item. */
  updatesPendingCount?: number;
  /** Dev-only: show Remote nav when backend has HSM_ENABLE_REMOTE=1 */
  remoteEnabled?: boolean;
}

export function AppSidebar({
  active,
  onNavigate,
  onAddServer,
  onImportServer,
  onManageInstances,
  onBeforeInstanceChange,
  updatesPendingCount = 0,
  remoteEnabled = false,
}: AppSidebarProps) {
  const visibleBottomNav = remoteEnabled
    ? bottomNav
    : bottomNav.filter((item) => item.name !== "remote");
  return (
    // Translucent, no live filter: the pre-softened art behind the shell shows through here only.
    <aside className="relative z-20 flex h-full w-[232px] shrink-0 flex-col border-r border-border bg-sidebar/80 px-2.5 py-3">
      <InstanceSwitcher
        onAddServer={onAddServer}
        onImportServer={onImportServer}
        onManageInstances={onManageInstances}
        onBeforeInstanceChange={onBeforeInstanceChange}
      />

      {/* -mx/px: the scroll box clips horizontally too, so give the active-item bar room. */}
      <nav aria-label="Main" className="-mx-2.5 flex-1 overflow-y-auto px-2.5">
        {topNav.map((group) => (
          <div key={group.label}>
            <p className="px-2.5 pt-4 pb-1.5 text-[10.5px] font-extrabold tracking-[0.09em] text-faint uppercase">
              {group.label}
            </p>
            <div className="space-y-0.5">
              {group.items.map((item) => (
                <SidebarButton
                  key={item.name}
                  item={item}
                  active={active === item.name}
                  badge={item.name === "updates" ? updatesPendingCount : undefined}
                  onClick={() => onNavigate(item.name)}
                />
              ))}
            </div>
          </div>
        ))}
      </nav>

      <nav aria-label="App" className="space-y-0.5 pt-2">
        {visibleBottomNav.map((item) => (
          <SidebarButton
            key={item.name}
            item={item}
            active={active === item.name}
            onClick={() => onNavigate(item.name)}
          />
        ))}
      </nav>

      <AppFooter variant="sidebar" onNavigateToExperimental={() => onNavigate("experimental")} />
    </aside>
  );
}

function SidebarButton({
  item,
  active,
  badge,
  onClick,
}: {
  item: NavItem;
  active: boolean;
  badge?: number;
  onClick: () => void;
}) {
  const Icon = item.icon;
  const showBadge = typeof badge === "number" && badge > 0;
  const badgeText = badge != null && badge > 9 ? "9+" : String(badge ?? "");
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? "page" : undefined}
      className={cn(
        "relative flex w-full items-center gap-2.5 rounded-md px-2.5 py-[7px] text-[13.5px] font-semibold transition-colors",
        active
          ? "bg-accent text-foreground"
          : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
      )}
    >
      {active && (
        <span
          aria-hidden="true"
          className="absolute top-1.5 bottom-1.5 -left-2.5 w-[3px] rounded-r-[3px] bg-foreground"
        />
      )}
      <Icon aria-hidden="true" className="h-4 w-4 shrink-0" />
      <span className="flex-1 text-left">{VIEW_LABELS[item.name]}</span>
      {showBadge && (
        <span
          className="flex h-[17px] min-w-[18px] shrink-0 items-center justify-center rounded-sm bg-status-update px-1.5 text-[11px] leading-none font-extrabold text-background tabular-nums"
          title="Pending updates"
        >
          {badgeText}
          <span className="sr-only"> pending updates</span>
        </span>
      )}
    </button>
  );
}

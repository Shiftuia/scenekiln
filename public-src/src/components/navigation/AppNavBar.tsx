import type { ReactNode } from "react";
import { NavLink } from "react-router-dom";

export interface NavTabItem {
  readonly path: string;
  readonly label: string;
}

export interface AppNavBarProps {
  tabs: readonly NavTabItem[];
  recordingIndicator?: ReactNode;
  showDesignSystem?: boolean;
}

export function AppNavBar({ tabs, recordingIndicator, showDesignSystem }: AppNavBarProps) {
  return (
    <nav className="flex min-w-0 items-center gap-1 overflow-x-auto border-b border-surface-4 px-4">
      {tabs.map((tab) => (
        <NavLink
          key={tab.path}
          to={`/${tab.path}`}
          className={({ isActive }) =>
            `shrink-0 whitespace-nowrap px-4 py-3 text-sm transition-colors duration-fast ease-standard ${
              isActive
                ? "border-b-2 border-accent font-semibold text-text-primary"
                : "text-text-muted hover:text-text-primary"
            }`
          }
        >
          {tab.label}
        </NavLink>
      ))}
      {recordingIndicator}
      <div className="ml-auto flex shrink-0 items-center gap-1">
        {showDesignSystem && (
          <NavLink
            to="/design"
            className={({ isActive }) =>
              `px-3 py-3 text-xs uppercase tracking-wide transition-colors duration-fast ease-standard ${
                isActive ? "text-accent-strong" : "text-text-faint hover:text-text-muted"
              }`
            }
          >
            Design system
          </NavLink>
        )}
        <a
          href="/features"
          target="_blank"
          rel="noopener noreferrer"
          className="shrink-0 whitespace-nowrap px-3 py-3 text-xs font-medium text-text-faint hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded-sm transition-colors duration-fast ease-standard"
          aria-label="Features overview"
          title="Features"
        >
          Features
        </a>
        <a
          href="/how-to-start"
          target="_blank"
          rel="noopener noreferrer"
          className="shrink-0 whitespace-nowrap px-3 py-3 text-xs font-medium text-text-faint hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded-sm transition-colors duration-fast ease-standard"
          aria-label="How to start guide"
          title="How to start"
        >
          How to start
        </a>
      </div>
    </nav>
  );
}

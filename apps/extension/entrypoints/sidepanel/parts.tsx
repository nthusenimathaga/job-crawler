// Small pieces the screens share. The icons are the ones in docs/Job Crawler Extension UI.html.
import { createContext, type ReactNode, useContext } from 'react';
import type { ErrorCode } from '@/lib/messages';

function Icon({ size, children }: { size: number; children: ReactNode }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {children}
    </svg>
  );
}

export const BackIcon = () => (
  <Icon size={18}>
    <path d="M19 12H5M11 6l-6 6 6 6" />
  </Icon>
);

export const SaveIcon = () => (
  <Icon size={16}>
    <path d="M6 3h12v18l-6-4-6 4z" />
  </Icon>
);

/** A bookmark with a plus: save the job on this tab. */
export const SavePageIcon = () => (
  <Icon size={16}>
    <path d="M6 3h12v18l-6-4-6 4z" />
    <path d="M12 7v6M9 10h6" />
  </Icon>
);

/** A list with an arrow taking from it: collect the jobs on a list. */
export const CollectIcon = () => (
  <Icon size={16}>
    <path d="M4 5h10M4 10h10M4 15h6" />
    <path d="M18 9v10M14.5 15.5 18 19l3.5-3.5" />
  </Icon>
);

export const OpenIcon = ({ size = 16 }: { size?: number }) => (
  <Icon size={size}>
    <path d="M14 4h6v6M20 4l-9 9" />
    <path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />
  </Icon>
);

export const UploadIcon = () => (
  <Icon size={20}>
    <path d="M12 16V4M7 9l5-5 5 5" />
    <path d="M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3" />
  </Icon>
);

export const LinkIcon = () => (
  <Icon size={20}>
    <path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1" />
    <path d="M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1" />
  </Icon>
);

export const PasteIcon = () => (
  <Icon size={20}>
    <rect x="6" y="4" width="12" height="17" rx="2" />
    <path d="M9 4V3h6v1" />
    <path d="M9 10h6M9 14h6" />
  </Icon>
);

export const SparkleIcon = ({ size = 16 }: { size?: number }) => (
  <Icon size={size}>
    <path d="M12 3l2 7 7 2-7 2-2 7-2-7-7-2 7-2z" />
  </Icon>
);

export const AlertIcon = () => (
  <Icon size={16}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 8v5M12 16h.01" />
  </Icon>
);

export const SearchIcon = ({ size = 22 }: { size?: number }) => (
  <Icon size={size}>
    <circle cx="11" cy="11" r="7" />
    <path d="m20 20-3.5-3.5" />
  </Icon>
);

export const ClockIcon = () => (
  <Icon size={16}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 7v5l3 2" />
  </Icon>
);

export const TrashIcon = () => (
  <Icon size={15}>
    <path d="M4 7h16M10 11v6M14 11v6" />
    <path d="M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12" />
    <path d="M9 7V4h6v3" />
  </Icon>
);

export const PlusIcon = () => (
  <Icon size={14}>
    <path d="M12 5v14M5 12h14" />
  </Icon>
);

const TrackerIcon = () => (
  <Icon size={20}>
    <path d="M9 6h11M9 12h11M9 18h11" />
    <path d="M4 6h.01M4 12h.01M4 18h.01" />
  </Icon>
);

const SettingsIcon = () => (
  <Icon size={20}>
    <path d="M4 6h10M4 12h4M12 12h8M4 18h12" />
    <circle cx="16" cy="6" r="2" />
    <circle cx="10" cy="12" r="2" />
    <circle cx="18" cy="18" r="2" />
  </Icon>
);

const JobsIcon = () => <SearchIcon size={20} />;

const ProfilesIcon = () => (
  <Icon size={20}>
    <circle cx="12" cy="8" r="4" />
    <path d="M4 21a8 8 0 0 1 16 0" />
  </Icon>
);

export type Tab = 'jobs' | 'profiles' | 'tracker' | 'settings';

/** The mock-up's bottom bar. */
export function BottomNav({ tab, onTab }: { tab: Tab; onTab(tab: Tab): void }) {
  return (
    <nav className="bottom-nav" aria-label="Main">
      <button aria-current={tab === 'jobs' ? 'page' : undefined} onClick={() => onTab('jobs')}>
        <JobsIcon />
        Jobs
      </button>
      <button aria-current={tab === 'profiles' ? 'page' : undefined} onClick={() => onTab('profiles')}>
        <ProfilesIcon />
        Profiles
      </button>
      <button aria-current={tab === 'tracker' ? 'page' : undefined} onClick={() => onTab('tracker')}>
        <TrackerIcon />
        Tracker
      </button>
      <button aria-current={tab === 'settings' ? 'page' : undefined} onClick={() => onTab('settings')}>
        <SettingsIcon />
        Settings
      </button>
    </nav>
  );
}

export const Logo = () => (
  <div className="logo">
    <Icon size={16}>
      <rect x="3" y="7" width="18" height="13" rx="2" />
      <path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
      <path d="M3 13h18" />
    </Icon>
  </div>
);

export function AppHeader({ children }: { children?: ReactNode }) {
  return (
    <header className="bar">
      <div className="brand">
        <Logo />
        <span className="wordmark">Job Crawler</span>
      </div>
      {children}
    </header>
  );
}

interface NoticeProps {
  title?: string;
  children: ReactNode;
  action?: { label: string; run(): void };
}

/** Loading, empty and failed states. */
export function Notice({ title, children, action }: NoticeProps) {
  return (
    <div className="notice" role="status">
      {title && <strong>{title}</strong>}
      <span>{children}</span>
      {action && (
        <button className="secondary" onClick={action.run}>
          {action.label}
        </button>
      )}
    </div>
  );
}

/** A line for the person: what went wrong, or what happened. A failed reply keeps its code. */
export type Problem = string | { code: ErrorCode; message: string };

/** Used up: the free plan's share for today, or the day's AI allowance. */
export const isLimit = (problem: Problem) =>
  typeof problem !== 'string' && (problem.code === 'plan_limit' || problem.code === 'rate_limited');

export const problemText = (problem: Problem) => (typeof problem === 'string' ? problem : problem.message);

/** Opens Settings at the plan, from anywhere signed in. */
export const UpgradeContext = createContext<(() => void) | null>(null);

/** A status line; a limit gets the warning card instead. */
export function ProblemLine({ problem, className }: { problem: Problem; className?: string }) {
  if (!problem) return null;
  if (typeof problem !== 'string' && isLimit(problem))
    return <LimitNotice code={problem.code} message={problem.message} />;
  return (
    <p className={className} role="status">
      {problemText(problem)}
    </p>
  );
}

function LimitNotice({ code, message }: { code: ErrorCode; message: string }) {
  const upgrade = useContext(UpgradeContext);
  const free = code === 'plan_limit';
  return (
    <div className="limit" role="alert">
      <span className="limit-icon">
        <AlertIcon />
      </span>
      <div className="limit-body">
        <strong className="limit-title">{free ? 'Free plan limit reached' : 'Today’s AI allowance is used up'}</strong>
        <span className="limit-text">{message}</span>
        {free && upgrade && (
          <button className="limit-upgrade" onClick={upgrade}>
            Upgrade to Unlimited
            <span aria-hidden="true">→</span>
          </button>
        )}
      </div>
    </div>
  );
}

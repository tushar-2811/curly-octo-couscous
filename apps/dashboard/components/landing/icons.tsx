/**
 * Brand marks for the landing page. Each tool keeps its own colors (they are logos, not UI
 * color); everything around them stays black, white and grey.
 */

type IconProps = { className?: string };

export const BRAND = 'Ontenure';

export function Logo({ dark = false }: { dark?: boolean }) {
  return (
    <span className="flex items-center gap-2.5 select-none">
      <span
        className={`flex size-8 items-center justify-center rounded-lg ${dark ? 'bg-white' : 'bg-black'}`}
        aria-hidden
      >
        <svg viewBox="0 0 24 24" fill="none" className="size-4">
          <defs>
            <linearGradient
              id="brand-mark"
              x1="4"
              y1="4"
              x2="20"
              y2="20"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#38BDF8" />
              <stop offset="50%" stopColor="#A78BFA" />
              <stop offset="100%" stopColor="#34D399" />
            </linearGradient>
          </defs>
          <path
            d="M6.5 4.5v15"
            stroke={dark ? '#000000' : '#FFFFFF'}
            strokeWidth="2.3"
            strokeLinecap="round"
          />
          <path
            d="M17.5 4.5L9.5 12l8 7.5"
            stroke="url(#brand-mark)"
            strokeWidth="2.3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="17.5" cy="4.5" r="1.6" fill="#38BDF8" />
          <circle cx="17.5" cy="19.5" r="1.6" fill="#34D399" />
        </svg>
      </span>
      <span className={`text-lg font-bold tracking-tight ${dark ? 'text-white' : 'text-black'}`}>
        {BRAND}
      </span>
    </span>
  );
}

export function GmailIcon({ className = 'size-5' }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="none" aria-hidden>
      <path
        d="M2.5 6.75V17.5C2.5 18.33 3.17 19 4 19H6.5V10.8L12 14.9L17.5 10.8V19H20C20.83 19 21.5 18.33 21.5 17.5V6.75C21.5 5.38 19.93 4.6 18.83 5.42L12 10.5L5.17 5.42C4.07 4.6 2.5 5.38 2.5 6.75Z"
        fill="#EA4335"
      />
      <path d="M2.5 6.75V17.5C2.5 18.33 3.17 19 4 19H6.5V10.8L2.5 7.8V6.75Z" fill="#4285F4" />
      <path d="M21.5 6.75V17.5C21.5 18.33 20.83 19 20 19H17.5V10.8L21.5 7.8V6.75Z" fill="#34A853" />
      <path
        d="M17.5 10.8L21.5 7.8V6.75C21.5 5.38 19.93 4.6 18.83 5.42L17.5 6.4V10.8Z"
        fill="#FBBC05"
      />
    </svg>
  );
}

export function GoogleChatIcon({ className = 'size-5' }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="none" aria-hidden>
      <path
        d="M17 4H6C4.9 4 4 4.9 4 6V16L7.5 13H17C18.1 13 19 12.1 19 11V6C19 4.9 18.1 4 17 4Z"
        fill="#00AC47"
      />
      <path
        d="M19 8H17V11C17 12.1 16.1 13 15 13H8V15C8 16.1 8.9 17 10 17H16.5L20 20V10C20 8.9 19.1 8 19 8Z"
        fill="#00832D"
      />
    </svg>
  );
}

export function GitHubIcon({ className = 'size-5' }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="#181717" aria-hidden>
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z"
      />
    </svg>
  );
}

export function BitbucketIcon({ className = 'size-5' }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="none" aria-hidden>
      <path
        d="M3.2 3.5a.6.6 0 00-.6.7l2.6 15.9a.8.8 0 00.8.7h12.2a.6.6 0 00.6-.5l2.6-16.1a.6.6 0 00-.6-.7H3.2z"
        fill="#2684FF"
      />
      <path d="M14.3 14.4H9.8l-1.2-6.3h6.8l-1.1 6.3z" fill="#FFFFFF" />
      <path
        d="M20.6 8.1h-5.2l-1.1 6.3H9.8l-5.1 6.1a.9.9 0 00.6.3h12.2a.6.6 0 00.6-.5l2.5-12.2z"
        fill="#0052CC"
      />
    </svg>
  );
}

export function JiraIcon({ className = 'size-5' }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="none" aria-hidden>
      <path
        d="M11.53 3L4 10.53L8.24 14.77L11.53 11.48L14.82 14.77L19.06 10.53L11.53 3Z"
        fill="#2684FF"
      />
      <path d="M11.53 11.48L8.24 14.77L11.53 18.06L14.82 14.77L11.53 11.48Z" fill="#0052CC" />
      <path d="M11.53 18.06L9.4 20.19L11.53 22.32L13.66 20.19L11.53 18.06Z" fill="#2684FF" />
    </svg>
  );
}

export function FigmaIcon({ className = 'size-5' }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="none" aria-hidden>
      <path
        d="M8.5 3.5H12V9H8.5C6.98 9 5.75 7.77 5.75 6.25C5.75 4.73 6.98 3.5 8.5 3.5Z"
        fill="#F24E1E"
      />
      <path
        d="M12 3.5H15.5C17.02 3.5 18.25 4.73 18.25 6.25C18.25 7.77 17.02 9 15.5 9H12V3.5Z"
        fill="#FF7262"
      />
      <path
        d="M12 9H15.5C17.02 9 18.25 10.23 18.25 11.75C18.25 13.27 17.02 14.5 15.5 14.5H12V9Z"
        fill="#1ABCFE"
      />
      <path
        d="M8.5 9H12V14.5H8.5C6.98 14.5 5.75 13.27 5.75 11.75C5.75 10.23 6.98 9 8.5 9Z"
        fill="#A259FF"
      />
      <path
        d="M8.5 14.5H12V17.25C12 18.77 10.77 20 9.25 20C7.73 20 6.5 18.77 6.5 17.25C6.5 15.73 7.23 14.5 8.5 14.5Z"
        fill="#0ACF83"
      />
    </svg>
  );
}

export function ReactIcon({ className = 'size-4' }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="none" aria-hidden>
      <circle cx="12" cy="12" r="2.1" fill="#00D8FF" />
      {[0, 60, 120].map((deg) => (
        <ellipse
          key={deg}
          cx="12"
          cy="12"
          rx="9.5"
          ry="3.7"
          transform={`rotate(${deg} 12 12)`}
          stroke="#00D8FF"
          strokeWidth="1.5"
        />
      ))}
    </svg>
  );
}

export function NextIcon({ className = 'size-4' }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="none" aria-hidden>
      <circle cx="12" cy="12" r="10" fill="#000000" />
      <path d="M9 16.5V7.5L16.5 17.5" stroke="#FFFFFF" strokeWidth="1.6" strokeLinecap="round" />
      <path d="M15 7.5V13" stroke="#FFFFFF" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

export function VueIcon({ className = 'size-4' }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="none" aria-hidden>
      <path d="M2 4h4l6 10.4L18 4h4L12 21 2 4z" fill="#41B883" />
      <path d="M6 4h3l3 5.2L15 4h3l-6 10.4L6 4z" fill="#34495E" />
    </svg>
  );
}

export function AngularIcon({ className = 'size-4' }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="none" aria-hidden>
      <path d="M12 2L3 5.3l1.4 11.9L12 22l7.6-4.8L21 5.3 12 2z" fill="#DD0031" />
      <path d="M12 2v20l7.6-4.8L21 5.3 12 2z" fill="#C3002F" />
      <path
        d="M12 4.5L6.4 17h2.1l1.1-2.8h4.8l1.1 2.8h2.1L12 4.5zm1.6 8H10.4L12 8.6l1.6 3.9z"
        fill="#FFFFFF"
      />
    </svg>
  );
}

export function SvelteIcon({ className = 'size-4' }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="none" aria-hidden>
      <path
        d="M19.2 4.6c-1.9-2.7-5.6-3.5-8.3-1.8L6.2 5.8a5.4 5.4 0 00-2.4 3.6c-.2 1.3 0 2.6.6 3.7a5.3 5.3 0 00-.8 2c-.3 1.4.1 2.9.9 4.1 1.9 2.7 5.6 3.5 8.3 1.8l4.7-3a5.4 5.4 0 002.4-3.6c.2-1.3 0-2.6-.6-3.7.4-.6.7-1.3.8-2 .3-1.4-.1-2.9-.9-4.1z"
        fill="#FF3E00"
      />
      <path
        d="M10.6 19.5a3.5 3.5 0 01-3.8-1.4 3.3 3.3 0 01-.6-2.5l.1-.4.1-.3.3.2c.6.4 1.3.8 2 1l.2.1v.2c0 .3.1.6.3.8.4.6 1.1.9 1.8.7l.4-.2 4.7-3a1 1 0 00.4-.6c.1-.3 0-.6-.2-.8a1.3 1.3 0 00-1.4-.5l-.4.2-1.8 1.1c-.3.2-.6.3-1 .4a3.5 3.5 0 01-3.8-1.4 3.3 3.3 0 01-.5-2.5 3.1 3.1 0 011.4-2l4.7-3c.3-.2.6-.3 1-.4a3.5 3.5 0 013.8 1.4c.5.7.7 1.6.6 2.5l-.1.4-.1.3-.3-.2c-.6-.4-1.3-.8-2-1l-.2-.1v-.2c0-.3-.1-.6-.3-.8a1.6 1.6 0 00-1.8-.7l-.4.2-4.7 3a1 1 0 00-.4.6c-.1.3 0 .6.2.8.3.5 1 .7 1.4.5l.4-.2 1.8-1.1c.3-.2.6-.3 1-.4a3.5 3.5 0 013.8 1.4c.5.7.7 1.6.5 2.5a3.1 3.1 0 01-1.4 2l-4.7 3c-.3.2-.6.3-1 .4z"
        fill="#FFFFFF"
      />
    </svg>
  );
}

export function TypeScriptIcon({ className = 'size-4' }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="none" aria-hidden>
      <rect x="3" y="3" width="18" height="18" rx="3" fill="#3178C6" />
      <path
        d="M7.5 11.2H12.3M9.9 11.2V17.5M14.2 16.8C14.8 17.2 15.6 17.5 16.4 17.5C17.4 17.5 18 17 18 16.2C18 15.4 17.4 15.1 16.2 14.7C15 14.3 14.3 13.8 14.3 12.8C14.3 11.8 15.2 11.1 16.4 11.1C17.1 11.1 17.7 11.3 18.1 11.6"
        stroke="#FFFFFF"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** Every tool and framework the frontend engineer works with today, for the scrolling strip. */
export const WORKS_WITH = [
  { name: 'Jira', Icon: JiraIcon },
  { name: 'GitHub', Icon: GitHubIcon },
  { name: 'Bitbucket', Icon: BitbucketIcon },
  { name: 'Figma', Icon: FigmaIcon },
  { name: 'Gmail', Icon: GmailIcon },
  { name: 'Google Chat', Icon: GoogleChatIcon },
  { name: 'React', Icon: ReactIcon },
  { name: 'Next.js', Icon: NextIcon },
  { name: 'Vue', Icon: VueIcon },
  { name: 'Angular', Icon: AngularIcon },
  { name: 'Svelte', Icon: SvelteIcon },
  { name: 'TypeScript', Icon: TypeScriptIcon },
];

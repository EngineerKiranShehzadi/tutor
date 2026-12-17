import Link from 'next/link';
import { Logo } from '@/components/ui/Logo';
import { ROLE_PICKER_PATH } from '@/lib/login-path';

interface FooterLink {
  href: string;
  label: string;
}

const homeLinks: FooterLink[] = [
  { href: '#how', label: 'How it works' },
  { href: '#what', label: 'What it does' },
  { href: '#faq', label: 'Questions' },
];

export function SiteFooter({
  sectionLinks = homeLinks,
  accountLink = { href: ROLE_PICKER_PATH, label: 'Get started' },
}: {
  sectionLinks?: FooterLink[];
  accountLink?: FooterLink;
}) {
  return (
    <footer className="bg-[var(--accent)] px-6 pb-8 pt-14 md:px-8">
      <div className="grid gap-10 sm:grid-cols-2 lg:grid-cols-[1.7fr_1fr_1fr_1fr] lg:gap-14">
        <div>
          <div className="mb-2.5 flex h-[22px] items-center">
            <Logo variant="dark" className="-ml-2.5 h-8 w-auto" />
          </div>
          <p className="hyphens-auto text-justify text-label leading-relaxed text-[#a7b3ad]">
            A tutor for one lecture at a time. It answers from what your instructor taught, and shows you where the answer came from.
          </p>
        </div>

        <div>
          <p className="mb-2.5 text-label font-semibold text-white">On this page</p>
          <ul className="flex flex-col gap-2">
            {sectionLinks.map(({ href, label }) => (
              <li key={href}>
                <a href={href} className="text-label text-[#a7b3ad] transition-colors hover:text-white">{label}</a>
              </li>
            ))}
          </ul>
        </div>

        <div>
          <p className="mb-2.5 text-label font-semibold text-white">Your account</p>
          <ul>
            <li>
              <Link href={accountLink.href} className="text-label text-[#a7b3ad] transition-colors hover:text-white">
                {accountLink.label}
              </Link>
            </li>
          </ul>
        </div>

        <div>
          <p className="mb-2.5 text-label font-semibold text-white">Lecture content</p>
          <p className="hyphens-auto text-justify text-label leading-relaxed text-[#a7b3ad]">
            The course recordings this tutor answers from are the work of{' '}
            <span className="text-white">Fazal Qadir Khan Islamic Institute Pakistan</span>.
            AskAI Tutor only retrieves what is already in them.
          </p>
        </div>
      </div>

      <div className="mt-12 flex flex-wrap items-center justify-between gap-3 border-t border-white/10 pt-6">
        <p className="text-label text-[#94a09a]">© 2026 AskAI Tutor</p>
        <p className="text-label text-[#94a09a]">Final year project · COMSATS University Islamabad, Lahore Campus</p>
      </div>
    </footer>
  );
}

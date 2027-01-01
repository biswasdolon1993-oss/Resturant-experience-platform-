import type { Metadata } from 'next';
import { ManagerSignupForm } from './manager-signup-form';

export const metadata: Metadata = {
  title: 'Manager Identity Initialization | Vyora Intelligence System',
  description:
    'Initialize a verified Vyora Manager ID with invitation-bound email verification and security credential enrollment.',
};

export default function ManagerSignupPage() {
  return (
    <main className="min-h-screen bg-[#090A0F] text-[#F1F5F9] selection:bg-[#E5B96F]/25 selection:text-[#E5B96F]">
      <header className="border-b border-white/[0.08] bg-[#0B0D14]/90 backdrop-blur-xl">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-4 py-4 sm:px-6">
          <div className="flex items-center gap-3.5">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-[#E5B96F]/40 bg-[#12141D] font-serif text-xl font-semibold tracking-wider text-[#E5B96F] shadow-[0_0_24px_rgba(229,185,111,0.08)]">V</div>
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-[0.22em] text-[#F1F5F9]">VYORA</p>
              <p className="text-[10px] uppercase tracking-[0.18em] text-[#94A3B8]">Hospitality Intelligence System</p>
            </div>
          </div>
          <div className="inline-flex items-center gap-2 rounded-full border border-white/[0.08] bg-[#12141D] px-3 py-1.5">
            <span className="h-1.5 w-1.5 rounded-full bg-[#E5B96F]" />
            <span className="text-[10px] font-medium uppercase tracking-[0.16em] text-[#CBD5E1]">Identity Enrollment</span>
          </div>
        </div>
      </header>
      <section className="mx-auto flex max-w-xl flex-col px-4 pb-20 pt-8 sm:px-6 sm:pt-12">
        <div className="mb-8">
          <div className="mb-3 flex items-center gap-3">
            <span className="text-[10px] font-semibold uppercase tracking-[0.22em] text-[#E5B96F]">Manager Onboarding</span>
            <span className="h-px w-10 bg-[#E5B96F]/40" />
          </div>
          <h1 className="font-serif text-3xl font-normal tracking-tight text-[#F8FAFC] sm:text-4xl">
            Initialize <span className="italic text-[#E5B96F]">Manager Identity</span>
          </h1>
          <p className="mt-2.5 text-sm leading-relaxed text-[#94A3B8]">
            Confirm your assigned Manager ID, verify the email authorized by the restaurant Owner, and enroll your security credentials.
          </p>
        </div>
        <ManagerSignupForm />
        <footer className="mt-8 border-t border-white/[0.06] pt-5 text-center">
          <p className="text-[10px] uppercase tracking-[0.2em] text-[#64748B]">
            Vyora Identity Enrollment • Backend Authority Required
          </p>
        </footer>
      </section>
    </main>
  );
}

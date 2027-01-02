import type { Metadata } from 'next';
import { ManagerSignupForm } from './manager-signup-form';

export const metadata: Metadata = {
  title: 'Manager Enrollment | Vyora',
  description:
    'Securely activate your Vyora Manager identity using your Owner-issued invitation, verified email, and device passkey.',
};

export default function ManagerSignupPage() {
  return (
    <main className="relative min-h-screen overflow-hidden bg-[#080B12] text-[#F5F2EA] selection:bg-[#D8B778]/30 selection:text-white">
      <div aria-hidden="true" className="pointer-events-none absolute inset-0">
        <div className="absolute -left-40 top-24 h-96 w-96 rounded-full bg-[#B58B4A]/[0.08] blur-3xl" />
        <div className="absolute -right-48 bottom-0 h-[32rem] w-[32rem] rounded-full bg-[#526B8D]/[0.10] blur-3xl" />
        <div className="absolute inset-0 opacity-[0.035] [background-image:linear-gradient(rgba(255,255,255,.7)_1px,transparent_1px),linear-gradient(90deg,rgba(255,255,255,.7)_1px,transparent_1px)] [background-size:52px_52px]" />
      </div>

      <header className="relative z-10 border-b border-white/[0.07] bg-[#080B12]/75 backdrop-blur-xl">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-5 py-4 sm:px-8">
          <a href="/manager-signup" aria-label="Vyora Manager Enrollment home" className="flex items-center gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center">
              <img src="/vyora-emblem.svg" alt="" aria-hidden="true" className="h-9 w-9 object-contain" />
            </span>
            <span className="min-w-0">
              <span className="block font-serif text-[15px] font-medium tracking-[.24em] text-[#E8C36F]">VYORA</span>
              <span className="mt-0.5 block text-[8px] uppercase tracking-[.16em] text-[#8792A3]">Hospitality intelligence</span>
            </span>
          </a>
          <div className="hidden items-center gap-2 rounded-full border border-white/[.09] bg-white/[.025] px-3 py-2 sm:flex">
            <span className="h-1.5 w-1.5 rounded-full bg-[#D8B778]" />
            <span className="text-[9px] font-medium uppercase tracking-[.18em] text-[#B8C0CB]">Secure manager enrollment</span>
          </div>
          <span className="text-[9px] font-medium uppercase tracking-[.16em] text-[#9BA5B4] sm:hidden">Manager access</span>
        </div>
      </header>

      <section className="relative z-10 mx-auto grid w-full max-w-6xl gap-10 px-5 pb-14 pt-9 sm:px-8 sm:pt-14 lg:grid-cols-[minmax(0,1fr)_minmax(420px,520px)] lg:items-center lg:gap-16 lg:py-16">
        <aside className="max-w-xl lg:pb-10">
          <div className="mb-5 inline-flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[.24em] text-[#D8B778]">
            <span className="h-px w-7 bg-[#D8B778]/70" />
            Owner-authorized onboarding
          </div>
          <h1 className="max-w-lg font-serif text-[2.65rem] font-normal leading-[1.08] tracking-[-.035em] text-[#F7F4ED] sm:text-5xl lg:text-[3.65rem]">
            Your role begins with a <span className="italic text-[#D8B778]">trusted identity.</span>
          </h1>
          <p className="mt-5 max-w-md text-sm leading-7 text-[#A3ADBA] sm:text-base">
            Complete your secure Manager enrollment. Vyora verifies the invitation issued by your restaurant Owner before activating your identity and device credentials.
          </p>
          <div className="mt-8 hidden space-y-5 border-l border-white/[.10] pl-5 lg:block">
            <div>
              <p className="text-xs font-medium text-[#E8E4DC]">Invitation-bound access</p>
              <p className="mt-1 text-xs leading-5 text-[#8792A3]">Your Manager ID and authorized email are supplied by Vyora.</p>
            </div>
            <div>
              <p className="text-xs font-medium text-[#E8E4DC]">Verified credentials</p>
              <p className="mt-1 text-xs leading-5 text-[#8792A3]">Email verification and passkey enrollment protect the activation process.</p>
            </div>
          </div>
        </aside>

        <div className="w-full min-w-0">
          <div className="mb-4 flex items-center justify-between px-1">
            <p className="text-[10px] font-semibold uppercase tracking-[.2em] text-[#AAB3C0]">Manager account setup</p>
            <span className="text-[10px] text-[#778394]">Private enrollment</span>
          </div>
          <ManagerSignupForm />
          <div className="mt-5 flex items-start gap-3 px-1">
            <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-[#D8B778]/30 text-[10px] text-[#D8B778]">i</span>
            <p className="text-[10px] leading-5 text-[#778394]">Only continue from an active invitation issued by your restaurant Owner. Never share your verification code, PIN, or device authentication prompt.</p>
          </div>
        </div>
      </section>

      <footer className="relative z-10 border-t border-white/[.06] px-5 py-5 sm:px-8">
        <div className="mx-auto flex max-w-6xl flex-col gap-2 text-[9px] uppercase tracking-[.15em] text-[#687486] sm:flex-row sm:items-center sm:justify-between">
          <span>VYORA • Hospitality Intelligence</span>
          <span>Manager identity enrollment · Server-verified activation</span>
        </div>
      </footer>
    </main>
  );
}
